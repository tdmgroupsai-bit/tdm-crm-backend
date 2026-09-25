import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Lead, UserRole, WhatsAppIntegrationStatus, WhatsAppMessageDirection, WhatsAppMessageStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { MetaApiError, MetaWhatsAppClientService } from './meta-whatsapp-client.service';

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
// Meta's re-engagement error for messages sent outside the 24h window.
const OUTSIDE_WINDOW_META_CODE = 131047;

@Injectable()
export class WhatsAppMessagingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly metaClient: MetaWhatsAppClientService,
  ) {}

  /**
   * Feeds the WhatsApp Inbox screen: every lead with a WhatsApp conversation
   * the caller can see — WHATSAPP-sourced leads plus leads from other
   * channels who later messaged in (matched by phone number) — each with
   * its most recent message for a preview snippet.
   * Scoping mirrors LeadsService.findAll exactly — individual contributors
   * (Agent/Presales/Postsales) see only their own assigned leads; Manager/
   * Admin/Super Admin see the whole organization's WhatsApp leads.
   */
  async listInbox(actor: AuthenticatedUser) {
    const isIndividualContributor = ([UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES] as UserRole[]).includes(
      actor.role,
    );

    const leads = await this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        whatsappMessages: { some: {} },
        ...(isIndividualContributor ? { assignedToId: actor.userId } : {}),
      },
      include: {
        assignedTo: { select: { id: true, firstName: true, lastName: true } },
        whatsappMessages: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });

    return leads
      .map((lead) => ({
        id: lead.id,
        fullName: lead.fullName,
        phone: lead.phone,
        status: lead.status,
        assignedTo: lead.assignedTo,
        lastMessage: lead.whatsappMessages[0] ?? null,
      }))
      .sort((a, b) => {
        const aTime = new Date(a.lastMessage?.createdAt ?? 0).getTime();
        const bTime = new Date(b.lastMessage?.createdAt ?? 0).getTime();
        return bTime - aTime;
      });
  }

  async listMessages(actor: AuthenticatedUser, leadId: string) {
    const lead = await this.getAccessibleLead(actor, leadId);

    const messages = await this.prisma.whatsAppMessage.findMany({
      where: { leadId: lead.id },
      orderBy: { createdAt: 'asc' },
    });

    const windowOpenUntil = await this.getWindowOpenUntil(lead.id);

    return {
      lead: { id: lead.id, fullName: lead.fullName, phone: lead.phone, source: lead.source },
      messages,
      windowOpenUntil,
      withinServiceWindow: !!windowOpenUntil && windowOpenUntil.getTime() > Date.now(),
    };
  }

  async sendMessage(actor: AuthenticatedUser, leadId: string, text: string) {
    const lead = await this.getAccessibleLead(actor, leadId);

    // Replies go to the exact WhatsApp number that messaged in — the lead
    // may have come from another channel (matched by phone number), in which
    // case sourceLeadId is that portal's id, not a WhatsApp number.
    const lastInbound = await this.prisma.whatsAppMessage.findFirst({
      where: { leadId: lead.id, direction: WhatsAppMessageDirection.INBOUND },
      orderBy: { createdAt: 'desc' },
      select: { fromPhone: true },
    });
    if (!lastInbound) {
      throw new BadRequestException('This lead has no WhatsApp conversation to reply to');
    }

    const integration = await this.prisma.whatsAppIntegration.findUnique({
      where: { organizationId: actor.organizationId },
    });
    if (!integration || !integration.isActive || integration.status !== WhatsAppIntegrationStatus.CONNECTED) {
      throw new BadRequestException('WhatsApp is not connected for your organization');
    }

    const windowOpenUntil = await this.getWindowOpenUntil(lead.id);
    if (!windowOpenUntil || windowOpenUntil.getTime() <= Date.now()) {
      throw new BadRequestException(
        "24-hour window closed: this lead hasn't messaged you in the last 24 hours, so WhatsApp blocks free-form replies. Ask them to message you again to reopen the window, or send an approved template message to restart the conversation.",
      );
    }

    const accessToken = this.encryption.decrypt(integration.accessTokenEncrypted);
    const to = lastInbound.fromPhone.replace(/^\+/, '');

    const message = await this.prisma.whatsAppMessage.create({
      data: {
        organizationId: actor.organizationId,
        integrationId: integration.id,
        leadId: lead.id,
        direction: WhatsAppMessageDirection.OUTBOUND,
        fromPhone: integration.displayPhoneNumber ?? integration.phoneNumberId,
        toPhone: to,
        messageType: 'text',
        textBody: text,
        status: WhatsAppMessageStatus.QUEUED,
        sentByUserId: actor.userId,
      },
    });

    try {
      const result = await this.metaClient.sendTextMessage(integration.phoneNumberId, accessToken, to, text);

      return await this.prisma.whatsAppMessage.update({
        where: { id: message.id },
        data: {
          waMessageId: result.messages?.[0]?.id,
          status: WhatsAppMessageStatus.SENT,
          waTimestamp: new Date(),
        },
      });
    } catch (err) {
      const metaErr = err instanceof MetaApiError ? err : null;

      await this.prisma.whatsAppMessage.update({
        where: { id: message.id },
        data: {
          status: WhatsAppMessageStatus.FAILED,
          errorCode: metaErr?.code ? String(metaErr.code) : undefined,
          errorMessage: metaErr?.message ?? 'Failed to send message',
        },
      });

      if (metaErr?.code === OUTSIDE_WINDOW_META_CODE) {
        throw new BadRequestException(
          "24-hour window closed: WhatsApp rejected this message because it's been more than 24 hours since this lead last messaged you. Ask them to message you again, or send an approved template message.",
        );
      }

      throw new BadRequestException(metaErr?.message ?? 'Failed to send WhatsApp message');
    }
  }

  /** Latest inbound message on this lead's thread defines when the 24h free-form window closes. */
  private async getWindowOpenUntil(leadId: string): Promise<Date | null> {
    const lastInbound = await this.prisma.whatsAppMessage.findFirst({
      where: { leadId, direction: WhatsAppMessageDirection.INBOUND },
      orderBy: { waTimestamp: 'desc' },
    });
    if (!lastInbound?.waTimestamp) return null;
    return new Date(lastInbound.waTimestamp.getTime() + SERVICE_WINDOW_MS);
  }

  /** Same access rule as lead status changes: the assignee, their manager, or an org admin/super admin. */
  private async getAccessibleLead(actor: AuthenticatedUser, leadId: string): Promise<Lead> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: { assignedTo: { select: { id: true, managerId: true } } },
    });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    const isOwnLead = lead.assignedToId === actor.userId;
    const isManagerOfAssignee = actor.role === UserRole.MANAGER && lead.assignedTo?.managerId === actor.userId;
    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);

    if (!isOwnLead && !isManagerOfAssignee && !isPrivileged) {
      throw new ForbiddenException("You do not have permission to view this lead's WhatsApp conversation");
    }

    return lead;
  }
}
