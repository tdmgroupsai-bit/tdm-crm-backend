import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import {
  LeadActivityType,
  LeadIntakeChannel,
  LeadSource,
  LeadStatus,
  Prisma,
  WhatsAppAdSource,
  WhatsAppIntegration,
  WhatsAppIntegrationStatus,
  WhatsAppMessageDirection,
  WhatsAppMessageStatus,
  WhatsAppWebhookEventStatus,
} from '@prisma/client';
import { timingSafeEqual } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import {
  LeadAllocationService,
  ManagerAllocationOutcome,
  projectTeamActionNeeded,
} from '../../lead-ingestion/services/lead-allocation.service';
import { LeadDedupService, normalizePhone } from '../../lead-ingestion/services/lead-dedup.service';
import { LeadNotificationsService } from '../../lead-ingestion/services/lead-notifications.service';
import { MetaWhatsAppClientService } from './meta-whatsapp-client.service';
import { MAX_WHATSAPP_MEDIA_BYTES, WhatsAppMediaStorageService } from './whatsapp-media-storage.service';
import { describeAd, ResolvedProject, WhatsAppAdSourceService } from './whatsapp-ad-source.service';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { isValidWebhookSignature } from '../utils/whatsapp-signature.util';
import {
  extractAdReferral,
  extractContent,
  mapMetaStatus,
  MetaMessage,
  MetaStatus,
  MetaWebhookPayload,
  MetaWebhookValue,
  META_USER_STOPPED_MARKETING,
  nextMessageStatus,
  optOutKeyword,
  summarizeWebhookPayload,
} from '../utils/whatsapp-payload.util';

const DEFAULT_EVENT_RETENTION_DAYS = 14;

const PROJECT_MATCH_LABEL: Record<ResolvedProject['matchedBy'], string> = {
  AD: 'the ad is linked to it',
  AD_KEYWORD: 'the ad names it',
  MESSAGE_KEYWORD: 'the message names it',
};

/** What processing one webhook POST found: failures mark the event FAILED, notes are informational. */
export interface WebhookProcessingResult {
  failures: string[];
  notes: string[];
}

@Injectable()
export class WhatsAppWebhookService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WhatsAppWebhookService.name);

  // Events are processed one at a time, in arrival order: two messages from
  // a brand-new number can't race each other into creating two leads, and
  // statuses can't overtake the message they're about.
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly encryption: EncryptionService,
    private readonly metaClient: MetaWhatsAppClientService,
    private readonly mediaStorage: WhatsAppMediaStorageService,
    private readonly allocationService: LeadAllocationService,
    private readonly dedupService: LeadDedupService,
    private readonly leadNotifications: LeadNotificationsService,
    private readonly adSources: WhatsAppAdSourceService,
    private readonly templates: WhatsAppTemplatesService,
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

  /**
   * The App Secret webhook signatures are checked with: the integration's
   * own, else the app-wide META_APP_SECRET, else null (nothing to check
   * with). Throws if a stored secret can't be decrypted — callers treat that
   * as a failed check, never as "no secret".
   */
  resolveAppSecret(integration: WhatsAppIntegration): string | null {
    if (integration.appSecretEncrypted) return this.encryption.decrypt(integration.appSecretEncrypted);
    return this.config.get<string>('META_APP_SECRET') || null;
  }

  /**
   * Entry point for every webhook POST: checks the signature, stores the raw
   * event, and queues the real work — so Meta gets its 200 in milliseconds
   * no matter how slow lead allocation or media downloads are. Returns
   * `accepted: false` only for a bad signature (the controller answers 401).
   */
  async receive(
    integration: WhatsAppIntegration,
    rawBody: Buffer | undefined,
    payload: MetaWebhookPayload,
    signatureHeader: string | undefined,
  ): Promise<{ accepted: boolean; signatureValid: boolean | null }> {
    let signatureValid: boolean | null;
    let signatureError: string | null = null;
    try {
      const secret = this.resolveAppSecret(integration);
      signatureValid = secret ? isValidWebhookSignature(rawBody, signatureHeader, secret) : null;
      if (signatureValid === false) {
        signatureError = signatureHeader
          ? 'Rejected: X-Hub-Signature-256 does not match the App Secret'
          : 'Rejected: X-Hub-Signature-256 header missing';
      }
    } catch {
      signatureValid = false;
      signatureError = 'Rejected: the stored App Secret could not be decrypted — re-enter it on the Integrations page';
    }

    const summary = summarizeWebhookPayload(payload);
    const ignoredReason = signatureError ?? (integration.isActive ? null : 'Ignored: WhatsApp integration is disabled');

    const event = await this.prisma.whatsAppWebhookEvent.create({
      data: {
        organizationId: integration.organizationId,
        integrationId: integration.id,
        signatureValid,
        object: summary.object,
        phoneNumberId: summary.phoneNumberId,
        eventType: summary.eventType,
        rawPayload: (payload ?? {}) as Prisma.InputJsonValue,
        processingStatus: ignoredReason ? WhatsAppWebhookEventStatus.IGNORED : WhatsAppWebhookEventStatus.PENDING,
        errorMessage: ignoredReason,
        processedAt: ignoredReason ? new Date() : null,
      },
    });

    if (signatureValid === null) {
      this.logger.warn(
        `WhatsApp webhook event ${event.id} accepted WITHOUT signature check — set an App Secret for org ${integration.organizationId} (or META_APP_SECRET)`,
      );
    }

    if (!ignoredReason) this.enqueue(event.id);

    return { accepted: signatureValid !== false, signatureValid };
  }

  /** Queues a stored event for processing; failures are recorded on the event, never thrown. */
  enqueue(eventId: string): void {
    this.queue = this.queue
      .then(() => this.processEvent(eventId))
      .catch((err) => this.logger.error(`WhatsApp webhook event ${eventId} crashed: ${err}`));
  }

  /** Resolves once everything queued so far has been processed — used by tests and the simulator. */
  drain(): Promise<void> {
    return this.queue;
  }

  async processEvent(eventId: string): Promise<void> {
    const event = await this.prisma.whatsAppWebhookEvent.findUnique({
      where: { id: eventId },
      include: { integration: true },
    });
    if (!event || event.processingStatus !== WhatsAppWebhookEventStatus.PENDING) return;

    let status: WhatsAppWebhookEventStatus;
    let errorMessage: string | null;
    try {
      const { failures, notes } = await this.handleEvent(event.integration, event.rawPayload as MetaWebhookPayload);
      status = failures.length ? WhatsAppWebhookEventStatus.FAILED : WhatsAppWebhookEventStatus.PROCESSED;
      errorMessage = [...failures, ...notes].join(' | ') || null;
    } catch (err) {
      status = WhatsAppWebhookEventStatus.FAILED;
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    if (status === WhatsAppWebhookEventStatus.FAILED) {
      this.logger.error(`WhatsApp webhook event ${eventId} failed: ${errorMessage}`);
    }

    await this.prisma.whatsAppWebhookEvent.update({
      where: { id: eventId },
      data: { processingStatus: status, errorMessage: errorMessage?.slice(0, 2000) ?? null, processedAt: new Date() },
    });
  }

  /**
   * Applies one webhook payload. Each message/status is handled on its own —
   * one bad item is recorded as a failure without blocking the rest, and an
   * unknown payload shape is simply skipped.
   */
  async handleEvent(integration: WhatsAppIntegration, payload: MetaWebhookPayload): Promise<WebhookProcessingResult> {
    const failures: string[] = [];
    const notes: string[] = [];

    for (const entry of payload?.entry ?? []) {
      for (const change of entry.changes ?? []) {
        // Meta's verdict on a template submitted from Follow-ups → Templates.
        if (change.field === 'message_template_status_update' || change.field === 'template_category_update') {
          try {
            notes.push(await this.templates.applyWebhookChange(integration, change.field, (change.value ?? {}) as never));
          } catch (err) {
            failures.push(`Template update: ${err instanceof Error ? err.message : err}`);
          }
          continue;
        }
        if (change.field !== 'messages') {
          notes.push(`Skipped "${change.field}" change (only "messages" is handled)`);
          continue;
        }
        const value = change.value;
        if (!value) continue;

        // The slug picked the integration; the payload must agree about
        // which business number it's for, or it isn't ours to apply.
        const phoneNumberId = value.metadata?.phone_number_id;
        if (phoneNumberId && phoneNumberId !== integration.phoneNumberId) {
          failures.push(
            `phone_number_id ${phoneNumberId} doesn't match this integration's number (${integration.phoneNumberId}) — change skipped`,
          );
          continue;
        }

        for (const message of value.messages ?? []) {
          try {
            const result = await this.ingestInboundMessage(integration, value, message);
            if (result.duplicate) notes.push(`Duplicate message ${message.id} skipped`);
            if (result.mediaError) notes.push(`Media for ${message.id} not stored: ${result.mediaError}`);
          } catch (err) {
            failures.push(`Message ${message.id}: ${err instanceof Error ? err.message : err}`);
          }
        }
        for (const status of value.statuses ?? []) {
          try {
            const applied = await this.applyStatusUpdate(status);
            if (!applied) notes.push(`Status "${status.status}" for unknown message ${status.id} ignored`);
          } catch (err) {
            failures.push(`Status ${status.id}: ${err instanceof Error ? err.message : err}`);
          }
        }
      }
    }

    return { failures, notes };
  }

  async ingestInboundMessage(
    integration: WhatsAppIntegration,
    value: MetaWebhookValue,
    message: MetaMessage,
  ): Promise<{ duplicate: boolean; mediaError?: string }> {
    if (message.id) {
      const existing = await this.prisma.whatsAppMessage.findUnique({ where: { waMessageId: message.id } });
      if (existing) return { duplicate: true }; // webhook retry — already logged
    }

    // wa_id is digits only (E.164 without the +); stored with the + everywhere.
    const waId = String(message.from ?? '').replace(/\D/g, '');
    if (!waId) throw new Error('Message has no sender (from)');
    const phone = `+${waId}`;
    const contact = value.contacts?.find((c) => c.wa_id === message.from) ?? value.contacts?.[0];
    const profileName = contact?.profile?.name;

    const content = extractContent(message);
    const lead = await this.findOrCreateLead(integration, waId, phone, profileName, message, content.textBody);

    let created;
    try {
      created = await this.prisma.whatsAppMessage.create({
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
          mediaFileName: content.mediaFileName,
          phoneNumberId: value.metadata?.phone_number_id ?? integration.phoneNumberId,
          rawPayload: { message, contact: contact ?? null } as unknown as Prisma.InputJsonValue,
          status: WhatsAppMessageStatus.DELIVERED,
          waTimestamp: message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date(),
        },
      });
    } catch (err) {
      // Lost a race with a concurrent retry of the same message — the unique
      // waMessageId already did the deduping.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { duplicate: true };
      throw err;
    }

    await this.prisma.whatsAppIntegration.update({
      where: { id: integration.id },
      data: { lastInboundAt: new Date() },
    });

    const optOut = optOutKeyword(content.textBody);
    if (optOut !== null && lead.whatsappOptedOut !== optOut) {
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: { whatsappOptedOut: optOut, whatsappOptedOutAt: optOut ? new Date() : null },
      });
    }

    const mediaError = content.mediaId
      ? await this.storeMedia(integration, created.id, content.mediaId, content.mediaMimeType)
      : null;

    return { duplicate: false, ...(mediaError ? { mediaError } : {}) };
  }

  /**
   * Copies an inbound attachment into our own storage: GET /{media-id} gives
   * a URL valid for ~5 minutes, which is then downloaded with the same token.
   * Returns the failure reason (also saved on the message), or null.
   */
  private async storeMedia(
    integration: WhatsAppIntegration,
    messageId: string,
    mediaId: string,
    mimeType: string | undefined,
  ): Promise<string | null> {
    try {
      const accessToken = this.encryption.decrypt(integration.accessTokenEncrypted);
      const info = await this.metaClient.fetchMediaInfo(mediaId, accessToken);
      if (info.file_size && info.file_size > MAX_WHATSAPP_MEDIA_BYTES) {
        throw new Error(`file is ${Math.round(info.file_size / 1024 / 1024)} MB, over the limit`);
      }
      const res = await this.metaClient.downloadMedia(info.url, accessToken);
      const effectiveMime = info.mime_type ?? mimeType;
      const { key, size } = await this.mediaStorage.save(res.body!, effectiveMime);

      await this.prisma.whatsAppMessage.update({
        where: { id: messageId },
        data: { mediaStorageKey: key, mediaSize: size, mediaMimeType: effectiveMime, mediaError: null },
      });
      return null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Could not store WhatsApp media ${mediaId} for message ${messageId}: ${reason}`);
      await this.prisma.whatsAppMessage.update({ where: { id: messageId }, data: { mediaError: reason.slice(0, 500) } });
      return reason;
    }
  }

  /**
   * Every inbound message from the same person lands on the same Lead:
   * matched on (source=WHATSAPP, sourceLeadId=wa_id) first, then by phone
   * number against leads from any other channel — so a 99acres lead who
   * later messages on WhatsApp gets the chat on their existing lead. The
   * first WhatsApp contact from someone already in the CRM, or a message
   * from a lost lead, counts as a re-enquiry (logged, and a lost lead is
   * reopened), and so does tapping one of our ads again. Only a number never
   * seen before creates a new Lead — tagged with the project its ad or first
   * message points at, and routed by routeNewLead.
   */
  private async findOrCreateLead(
    integration: WhatsAppIntegration,
    waId: string,
    phone: string,
    profileName: string | undefined,
    message: MetaMessage,
    messageText: string | undefined,
  ) {
    const { organizationId } = integration;
    const referral = extractAdReferral(message);
    const adSource = referral ? await this.adSources.record(organizationId, referral) : null;
    const source = adSource ? LeadSource.META_CLICK_TO_WHATSAPP : LeadSource.WHATSAPP;

    // A lead first captured from an ad click is saved under the ad source.
    const existing =
      (await this.prisma.lead.findUnique({
        where: { source_sourceLeadId: { source: LeadSource.WHATSAPP, sourceLeadId: waId } },
      })) ??
      (await this.prisma.lead.findUnique({
        where: { source_sourceLeadId: { source: LeadSource.META_CLICK_TO_WHATSAPP, sourceLeadId: waId } },
      })) ??
      (await this.dedupService.findExistingByPhone(organizationId, phone));

    if (existing) {
      const hasThread = await this.prisma.whatsAppMessage.findFirst({
        where: { leadId: existing.id },
        select: { id: true },
      });
      if (!hasThread || existing.status === LeadStatus.LOST || adSource) {
        // Someone already in the CRM keeps their owner whichever project's ad
        // they tap — the new interest is noted on their lead instead.
        const advertised = adSource ? await this.adSources.resolveProject(organizationId, adSource, null) : null;
        const { lead } = await this.dedupService.recordReEnquiry(existing, {
          source,
          channel: adSource ? `${describeAd(adSource)}${advertised ? ` for project ${advertised.name}` : ''}` : 'WhatsApp',
          details: {
            waId,
            profileName: profileName ?? null,
            ...(adSource ? { adId: adSource.adId, adHeadline: adSource.headline, projectId: advertised?.id ?? null } : {}),
          },
        });
        return lead;
      }
      return existing;
    }

    const project = await this.adSources.resolveProject(organizationId, adSource, messageText);
    const { assigneeId: assignedToId, outcome, actionNeeded } = await this.routeNewLead(organizationId, adSource, project);

    const lead = await this.prisma.lead.create({
      data: {
        organizationId,
        source,
        sourceLeadId: waId,
        fullName: profileName?.trim() || `WhatsApp ${phone}`,
        phone,
        phoneNormalized: normalizePhone(phone),
        projectId: project?.id ?? null,
        adSourceId: adSource?.id ?? null,
        receivedAt: new Date(),
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
        intakeChannel: LeadIntakeChannel.WHATSAPP,
      },
    });

    const channel = adSource ? describeAd(adSource) : 'WhatsApp';

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead captured from ${adSource ? channel : 'an inbound WhatsApp message'}${
          project ? ` for project ${project.name} (${PROJECT_MATCH_LABEL[project.matchedBy]})` : ''
        }${
          assignedToId
            ? ' and auto-assigned to a manager'
            : outcome === 'AD_NOT_MAPPED'
              ? ' — waiting for the ad to be linked to a project'
              : ''
        }`,
        metadata: {
          assignedToId,
          source,
          projectId: project?.id ?? null,
          projectMatchedBy: project?.matchedBy ?? null,
          adSourceId: adSource?.id ?? null,
          adId: adSource?.adId ?? null,
          allocation: outcome,
        },
      },
    });

    await this.leadNotifications.notifyCaptured(lead, channel, null, actionNeeded);
    await this.leadNotifications.notifyAssigned(lead, {
      how: `auto-assigned from WhatsApp${project ? ` for project ${project.name}` : ''}`,
    });

    this.logger.log(`New WhatsApp lead ${lead.id} captured for org ${organizationId} (${outcome})`);

    return lead;
  }

  /**
   * Who a brand-new WhatsApp lead goes to. WhatsApp leads are a Manager's:
   * one for a project rotates among that project's Managers, anything else
   * among every Manager in the organization. `actionNeeded` is what an Admin
   * has to sort out when that didn't go cleanly:
   *  - the lead's ad isn't linked to a project yet (project-wise
   *    organizations only) — it waits unassigned until the ad is mapped,
   *    which hands it to that project's team (see mapToProject)
   *  - the project has no Managers yet — it went org-wide meanwhile
   *  - the project's Managers are all away today — it waits unassigned
   */
  private async routeNewLead(
    organizationId: string,
    adSource: WhatsAppAdSource | null,
    project: ResolvedProject | null,
  ): Promise<{ assigneeId: string | null; outcome: ManagerAllocationOutcome | 'AD_NOT_MAPPED'; actionNeeded: string | null }> {
    if (adSource && !project && (await this.allocationService.routesByProject(organizationId))) {
      return {
        assigneeId: null,
        outcome: 'AD_NOT_MAPPED',
        actionNeeded:
          `It came from ${describeAd(adSource)} that isn't linked to a project yet, so it is waiting unassigned. ` +
          `Link the ad to its project and make sure that project has managers — the lead will then go to that project's team.`,
      };
    }

    const allocation = await this.allocationService.allocateToManager(
      organizationId,
      project?.id ?? null,
      LeadIntakeChannel.WHATSAPP,
    );

    return { ...allocation, actionNeeded: project ? projectTeamActionNeeded(allocation, project.name) : null };
  }

  /** Returns false when the status is for a message we never stored (e.g. sent from Meta's own test tools). */
  async applyStatusUpdate(status: MetaStatus): Promise<boolean> {
    const message = await this.prisma.whatsAppMessage.findUnique({ where: { waMessageId: status.id } });
    if (!message) return false;

    const incoming = mapMetaStatus(status.status);
    const error = status.errors?.[0];
    const errorDetail = error ? [error.title ?? error.message, error.error_data?.details].filter(Boolean).join(' — ') : null;

    await this.prisma.whatsAppMessage.update({
      where: { id: message.id },
      data: {
        status: nextMessageStatus(message.status, incoming),
        errorCode: error ? String(error.code) : message.errorCode,
        errorMessage: errorDetail ?? message.errorMessage,
      },
    });

    // Meta refused because this person turned off marketing messages from us.
    if (error && String(error.code) === META_USER_STOPPED_MARKETING) {
      await this.prisma.lead.updateMany({
        where: { id: message.leadId, whatsappOptedOut: false },
        data: { whatsappOptedOut: true, whatsappOptedOutAt: new Date() },
      });
    }

    if (incoming !== WhatsAppMessageStatus.FAILED) {
      await this.prisma.whatsAppIntegration.update({
        where: { id: message.integrationId },
        data: { lastOutboundAt: new Date() },
      });
    }
    return true;
  }

  /** Events still PENDING were cut off by a restart — pick them back up. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const pending = await this.prisma.whatsAppWebhookEvent.findMany({
        where: { processingStatus: WhatsAppWebhookEventStatus.PENDING },
        orderBy: { receivedAt: 'asc' },
        select: { id: true },
        take: 500,
      });
      pending.forEach((e) => this.enqueue(e.id));
      if (pending.length) this.logger.log(`Re-queued ${pending.length} unprocessed WhatsApp webhook event(s)`);
    } catch (err) {
      this.logger.error(`Could not re-queue pending WhatsApp webhook events: ${err}`);
    }
  }

  /** Daily retention purge of the raw webhook log. */
  @Cron('30 3 * * *')
  async purgeOldEvents(): Promise<void> {
    const days = Number(this.config.get('WHATSAPP_WEBHOOK_EVENT_RETENTION_DAYS')) || DEFAULT_EVENT_RETENTION_DAYS;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const { count } = await this.prisma.whatsAppWebhookEvent.deleteMany({ where: { receivedAt: { lt: cutoff } } });
    if (count) this.logger.log(`Purged ${count} WhatsApp webhook event(s) older than ${days} days`);
  }
}
