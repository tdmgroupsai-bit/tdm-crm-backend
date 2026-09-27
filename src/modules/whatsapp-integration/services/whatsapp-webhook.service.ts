import { Injectable, Logger } from '@nestjs/common';
import {
  LeadActivityType,
  LeadIntakeChannel,
  LeadSource,
  LeadStatus,
  WhatsAppIntegration,
  WhatsAppIntegrationStatus,
  WhatsAppMessageDirection,
  WhatsAppMessageStatus,
} from '@prisma/client';
import { timingSafeEqual } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { LeadAllocationService } from '../../lead-ingestion/services/lead-allocation.service';
import { LeadDedupService, normalizePhone } from '../../lead-ingestion/services/lead-dedup.service';
import { LeadNotificationsService } from '../../lead-ingestion/services/lead-notifications.service';

interface MetaMessage {
  id: string;
  from: string;
  timestamp?: string;
  type: string;
  text?: { body: string };
  button?: { text: string };
  interactive?: { button_reply?: { title: string }; list_reply?: { title: string } };
  image?: MetaMedia;
  document?: MetaMedia;
  audio?: MetaMedia;
  video?: MetaMedia;
  sticker?: MetaMedia;
  location?: { latitude: number; longitude: number };
}

interface MetaMedia {
  id?: string;
  mime_type?: string;
  caption?: string;
}

interface MetaStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  errors?: { code: number; title: string }[];
}

interface MetaWebhookValue {
  contacts?: { wa_id: string; profile?: { name?: string } }[];
  messages?: MetaMessage[];
  statuses?: MetaStatus[];
}

interface MetaWebhookPayload {
  entry?: { changes?: { field: string; value: MetaWebhookValue }[] }[];
}

@Injectable()
export class WhatsAppWebhookService {
  private readonly logger = new Logger(WhatsAppWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
    private readonly dedupService: LeadDedupService,
    private readonly leadNotifications: LeadNotificationsService,
  ) {}

  findBySlug(slug: string): Promise<WhatsAppIntegration | null> {
    return this.prisma.whatsAppIntegration.findUnique({ where: { webhookSlug: slug } });
  }

  /** Constant-time comparison — the verify token doubles as a shared secret during the handshake. */
  isVerifyTokenValid(integration: WhatsAppIntegration, providedToken: string): boolean {
    const expected = Buffer.from(integration.verifyToken);
    const actual = Buffer.from(providedToken ?? '');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  /** Called once the GET handshake succeeds — this is what flips Pending -> Connected. */
  async markVerified(integrationId: string): Promise<void> {
    await this.prisma.whatsAppIntegration.update({
      where: { id: integrationId },
      data: { status: WhatsAppIntegrationStatus.CONNECTED, verifiedAt: new Date(), lastError: null },
    });
  }

  async handleEvent(integration: WhatsAppIntegration, payload: MetaWebhookPayload): Promise<void> {
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value) continue;

        for (const message of value.messages ?? []) {
          await this.ingestInboundMessage(integration, value, message);
        }
        for (const status of value.statuses ?? []) {
          await this.applyStatusUpdate(status);
        }
      }
    }
  }

  private async ingestInboundMessage(
    integration: WhatsAppIntegration,
    value: MetaWebhookValue,
    message: MetaMessage,
  ): Promise<void> {
    if (message.id) {
      const existing = await this.prisma.whatsAppMessage.findUnique({ where: { waMessageId: message.id } });
      if (existing) return; // webhook retry — already logged
    }

    const waId = message.from;
    const phone = waId.startsWith('+') ? waId : `+${waId}`;
    const profileName = value.contacts?.find((c) => c.wa_id === waId)?.profile?.name;

    const lead = await this.findOrCreateLead(integration, waId, phone, profileName);
    const content = this.extractContent(message);

    await this.prisma.whatsAppMessage.create({
      data: {
        organizationId: integration.organizationId,
        integrationId: integration.id,
        leadId: lead.id,
        waMessageId: message.id,
        direction: WhatsAppMessageDirection.INBOUND,
        fromPhone: phone,
        toPhone: integration.displayPhoneNumber ?? integration.phoneNumberId,
        messageType: content.messageType,
        textBody: content.textBody,
        mediaId: content.mediaId,
        mediaMimeType: content.mediaMimeType,
        status: WhatsAppMessageStatus.DELIVERED,
        waTimestamp: message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date(),
      },
    });

    await this.prisma.whatsAppIntegration.update({
      where: { id: integration.id },
      data: { lastInboundAt: new Date() },
    });
  }

  /**
   * Every inbound message from the same person lands on the same Lead:
   * matched on (source=WHATSAPP, sourceLeadId=wa_id) first, then by phone
   * number against leads from any other channel — so a 99acres lead who
   * later messages on WhatsApp gets the chat on their existing lead. The
   * first WhatsApp contact from someone already in the CRM, or a message
   * from a lost lead, counts as a re-enquiry (logged, and a lost lead is
   * reopened). Only a number never seen before creates a new Lead, run
   * through the normal autopilot/round-robin allocator like every channel.
   */
  private async findOrCreateLead(
    integration: WhatsAppIntegration,
    waId: string,
    phone: string,
    profileName?: string,
  ) {
    const existing =
      (await this.prisma.lead.findUnique({
        where: { source_sourceLeadId: { source: LeadSource.WHATSAPP, sourceLeadId: waId } },
      })) ?? (await this.dedupService.findExistingByPhone(integration.organizationId, phone));

    if (existing) {
      const hasThread = await this.prisma.whatsAppMessage.findFirst({
        where: { leadId: existing.id },
        select: { id: true },
      });
      if (!hasThread || existing.status === LeadStatus.LOST) {
        const { lead } = await this.dedupService.recordReEnquiry(existing, {
          source: LeadSource.WHATSAPP,
          channel: 'WhatsApp',
          details: { waId, profileName: profileName ?? null },
        });
        return lead;
      }
      return existing;
    }

    const assignedToId = await this.allocationService.selectAssignee(integration.organizationId, null);

    const lead = await this.prisma.lead.create({
      data: {
        organizationId: integration.organizationId,
        source: LeadSource.WHATSAPP,
        sourceLeadId: waId,
        fullName: profileName?.trim() || `WhatsApp ${phone}`,
        phone,
        phoneNormalized: normalizePhone(phone),
        receivedAt: new Date(),
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
        intakeChannel: LeadIntakeChannel.WHATSAPP,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead captured from an inbound WhatsApp message${assignedToId ? ' and auto-assigned' : ''}`,
        metadata: { assignedToId, source: LeadSource.WHATSAPP },
      },
    });

    await this.leadNotifications.notifyCaptured(lead, 'WhatsApp');
    await this.leadNotifications.notifyAssigned(lead, { how: 'auto-assigned from WhatsApp' });

    this.logger.log(`New WhatsApp lead ${lead.id} captured for org ${integration.organizationId}`);

    return lead;
  }

  private extractContent(message: MetaMessage): {
    messageType: string;
    textBody?: string;
    mediaId?: string;
    mediaMimeType?: string;
  } {
    switch (message.type) {
      case 'text':
        return { messageType: 'text', textBody: message.text?.body };
      case 'button':
        return { messageType: 'text', textBody: message.button?.text };
      case 'interactive':
        return {
          messageType: 'text',
          textBody:
            message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title ?? '[interactive reply]',
        };
      case 'image':
      case 'document':
      case 'audio':
      case 'video':
      case 'sticker': {
        const media = message[message.type as 'image' | 'document' | 'audio' | 'video' | 'sticker'];
        return {
          messageType: message.type,
          // Media download/re-hosting isn't implemented yet — we keep the
          // caption and Meta's mediaId (useful for a manual lookup) rather
          // than silently dropping the message. See module notes.
          textBody: media?.caption || `[${message.type} received — media preview not yet supported]`,
          mediaId: media?.id,
          mediaMimeType: media?.mime_type,
        };
      }
      case 'location':
        return {
          messageType: 'location',
          textBody: `Location shared: ${message.location?.latitude}, ${message.location?.longitude}`,
        };
      default:
        return { messageType: message.type || 'unknown', textBody: '[unsupported message type]' };
    }
  }

  private async applyStatusUpdate(status: MetaStatus): Promise<void> {
    const message = await this.prisma.whatsAppMessage.findUnique({ where: { waMessageId: status.id } });
    if (!message) return;

    const mapped = this.mapStatus(status.status);
    const error = status.errors?.[0];

    await this.prisma.whatsAppMessage.update({
      where: { id: message.id },
      data: {
        status: mapped,
        errorCode: error ? String(error.code) : message.errorCode,
        errorMessage: error?.title ?? message.errorMessage,
      },
    });

    if (mapped !== WhatsAppMessageStatus.FAILED) {
      await this.prisma.whatsAppIntegration.update({
        where: { id: message.integrationId },
        data: { lastOutboundAt: new Date() },
      });
    }
  }

  private mapStatus(raw: MetaStatus['status']): WhatsAppMessageStatus {
    switch (raw) {
      case 'sent':
        return WhatsAppMessageStatus.SENT;
      case 'delivered':
        return WhatsAppMessageStatus.DELIVERED;
      case 'read':
        return WhatsAppMessageStatus.READ;
      case 'failed':
        return WhatsAppMessageStatus.FAILED;
      default:
        return WhatsAppMessageStatus.SENT;
    }
  }
}
