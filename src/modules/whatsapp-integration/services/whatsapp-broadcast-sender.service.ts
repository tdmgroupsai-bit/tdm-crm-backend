import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import {
  LeadActivityType,
  LeadProgressStage,
  LeadStatus,
  Prisma,
  TaskType,
  WhatsAppBroadcast,
  WhatsAppBroadcastRecipient,
  WhatsAppBroadcastRecipientStatus,
  WhatsAppBroadcastStatus,
  WhatsAppIntegration,
  WhatsAppIntegrationStatus,
  WhatsAppMessageDirection,
  WhatsAppMessageStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { BrochureStorageService } from '../../user-integration/org_specific_admin/services/brochure-storage.service';
import { MetaApiError, MetaWhatsAppClientService } from './meta-whatsapp-client.service';
import { LeadAutoTasksService } from '../../lead-ingestion/services/lead-auto-tasks.service';
import {
  CONTENT_PROJECT_SELECT,
  ContentContext,
  ContentProject,
  LEAD_CONTENT_SELECT,
  leadContent,
  ParameterSetting,
} from '../utils/follow-up-content.util';
import {
  buildTemplateComponents,
  HeaderMedia,
  renderTemplateText,
  TemplateDescriptor,
} from '../utils/whatsapp-template.util';
import { META_USER_STOPPED_MARKETING } from '../utils/whatsapp-payload.util';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Pause between sends — far below Meta's 80 messages/second, and gentle on the number's quality rating. */
const SEND_GAP_MS = 150;
const BATCH_SIZE = 20;

/**
 * Meta errors that will fail every remaining message the same way (bad
 * token, account locked or unpaid, template paused or changed, daily limit
 * reached…) — the follow-up stops instead of burning through the list.
 */
const FATAL_META_CODES = new Set([
  0, 3, 10, 190, 200, 131031, 131042, 131048, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 133010, 80007,
]);
/** "Too many messages too fast" — wait and try the same message again. */
const THROUGHPUT_META_CODE = 130429;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class StopBroadcast extends Error {}

/**
 * Sends queued WhatsApp follow-ups in the background, one message at a time.
 * Each recipient is claimed (PENDING → SENDING) before its message goes out,
 * so a lead is never sent the same follow-up twice; follow-ups cut off by a
 * restart pick up where they stopped.
 */
@Injectable()
export class WhatsAppBroadcastSenderService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WhatsAppBroadcastSenderService.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly metaClient: MetaWhatsAppClientService,
    private readonly brochureStorage: BrochureStorageService,
    private readonly autoTasks: LeadAutoTasksService,
  ) {}

  /** Starts sending a follow-up now, unless it's already being sent. */
  kick(broadcastId: string): void {
    if (this.running.has(broadcastId)) return;
    this.running.add(broadcastId);
    void this.run(broadcastId)
      .catch((err) => this.logger.error(`Follow-up ${broadcastId} stopped unexpectedly: ${err}`))
      .finally(() => this.running.delete(broadcastId));
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      // A recipient left mid-send by a restart may or may not have got the message — don't risk a double send.
      const { count } = await this.prisma.whatsAppBroadcastRecipient.updateMany({
        where: { status: WhatsAppBroadcastRecipientStatus.SENDING },
        data: {
          status: WhatsAppBroadcastRecipientStatus.FAILED,
          errorMessage: 'Interrupted by a server restart — check the lead’s WhatsApp chat before sending again',
        },
      });
      if (count) this.logger.warn(`${count} follow-up message(s) were interrupted by a restart`);
      await this.resumeQueued();
    } catch (err) {
      this.logger.error(`Could not resume WhatsApp follow-ups: ${err}`);
    }
  }

  /** Safety net: anything queued but not running (a restart, a lost kick) gets going within a minute. */
  @Interval(60_000)
  async resumeQueued(): Promise<void> {
    const pending = await this.prisma.whatsAppBroadcast.findMany({
      where: { status: { in: [WhatsAppBroadcastStatus.QUEUED, WhatsAppBroadcastStatus.SENDING] } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    pending.forEach((b) => this.kick(b.id));
  }

  private async run(broadcastId: string): Promise<void> {
    const broadcast = await this.prisma.whatsAppBroadcast.findUnique({
      where: { id: broadcastId },
      include: {
        createdBy: { select: { email: true, firstName: true, lastName: true } },
        organization: { select: { name: true } },
        project: { select: CONTENT_PROJECT_SELECT },
      },
    });
    if (!broadcast) return;
    if (broadcast.status !== WhatsAppBroadcastStatus.QUEUED && broadcast.status !== WhatsAppBroadcastStatus.SENDING) {
      return;
    }

    await this.prisma.whatsAppBroadcast.update({
      where: { id: broadcastId },
      data: { status: WhatsAppBroadcastStatus.SENDING, startedAt: broadcast.startedAt ?? new Date() },
    });

    const integration = await this.prisma.whatsAppIntegration.findUnique({
      where: { organizationId: broadcast.organizationId },
    });
    if (!integration || !integration.isActive || integration.status !== WhatsAppIntegrationStatus.CONNECTED) {
      await this.stop(broadcastId, 'WhatsApp is not connected for your organization');
      return;
    }

    const template = broadcast.template as unknown as TemplateDescriptor;
    const ctx: ContentContext = {
      template,
      parameters: broadcast.parameters as unknown as Record<string, ParameterSetting>,
      attachBrochure: broadcast.attachBrochure,
      fixedProject: broadcast.project,
      senderName: `${broadcast.createdBy.firstName} ${broadcast.createdBy.lastName}`.trim(),
      organizationName: broadcast.organization.name,
    };
    const accessToken = this.encryption.decrypt(integration.accessTokenEncrypted);
    // One upload per project brochure for the whole follow-up (Meta keeps media for 30 days).
    const mediaByProject = new Map<string, Promise<string>>();

    try {
      for (;;) {
        const current = await this.prisma.whatsAppBroadcast.findUnique({
          where: { id: broadcastId },
          select: { status: true },
        });
        if (current?.status !== WhatsAppBroadcastStatus.SENDING) return; // cancelled meanwhile

        const batch = await this.prisma.whatsAppBroadcastRecipient.findMany({
          where: { broadcastId, status: WhatsAppBroadcastRecipientStatus.PENDING },
          orderBy: { createdAt: 'asc' },
          take: BATCH_SIZE,
        });
        if (!batch.length) break;

        for (const recipient of batch) {
          const claimed = await this.prisma.whatsAppBroadcastRecipient.updateMany({
            where: { id: recipient.id, status: WhatsAppBroadcastRecipientStatus.PENDING },
            data: { status: WhatsAppBroadcastRecipientStatus.SENDING },
          });
          if (!claimed.count) continue;
          await this.sendOne(broadcast, recipient, ctx, integration, accessToken, mediaByProject);
          await sleep(SEND_GAP_MS);
        }
      }
    } catch (err) {
      const reason = err instanceof StopBroadcast ? err.message : `Unexpected error: ${(err as Error).message}`;
      await this.stop(broadcastId, reason);
      return;
    }

    await this.prisma.whatsAppBroadcast.updateMany({
      where: { id: broadcastId, status: WhatsAppBroadcastStatus.SENDING },
      data: { status: WhatsAppBroadcastStatus.COMPLETED, completedAt: new Date() },
    });
    await this.prisma.whatsAppIntegration.update({
      where: { id: integration.id },
      data: { lastOutboundAt: new Date() },
    });
  }

  /** Ends a follow-up early: what's still waiting is marked as not sent, with the reason. */
  private async stop(broadcastId: string, reason: string): Promise<void> {
    this.logger.warn(`Follow-up ${broadcastId} stopped: ${reason}`);
    await this.prisma.$transaction([
      this.prisma.whatsAppBroadcastRecipient.updateMany({
        where: {
          broadcastId,
          status: { in: [WhatsAppBroadcastRecipientStatus.PENDING, WhatsAppBroadcastRecipientStatus.SENDING] },
        },
        data: { status: WhatsAppBroadcastRecipientStatus.FAILED, errorMessage: `Not sent — the follow-up stopped: ${reason}` },
      }),
      this.prisma.whatsAppBroadcast.updateMany({
        where: { id: broadcastId, status: { in: [WhatsAppBroadcastStatus.QUEUED, WhatsAppBroadcastStatus.SENDING] } },
        data: { status: WhatsAppBroadcastStatus.FAILED, lastError: reason, completedAt: new Date() },
      }),
    ]);
  }

  private async sendOne(
    broadcast: WhatsAppBroadcast & { createdBy: { email: string } },
    recipient: WhatsAppBroadcastRecipient,
    ctx: ContentContext,
    integration: WhatsAppIntegration,
    accessToken: string,
    mediaByProject: Map<string, Promise<string>>,
  ): Promise<void> {
    const finish = (data: Prisma.WhatsAppBroadcastRecipientUpdateInput) =>
      this.prisma.whatsAppBroadcastRecipient.update({ where: { id: recipient.id }, data });

    const lead = await this.prisma.lead.findUnique({
      where: { id: recipient.leadId },
      select: { ...LEAD_CONTENT_SELECT, status: true, progressStage: true },
    });
    if (!lead) {
      await finish({ status: WhatsAppBroadcastRecipientStatus.FAILED, errorMessage: 'The lead was deleted' });
      return;
    }

    // Built again from the lead as it is now — they may have opted out since the follow-up was queued.
    const content = leadContent(ctx, lead);
    if ('skipReason' in content) {
      await finish({ status: WhatsAppBroadcastRecipientStatus.SKIPPED, skipReason: content.skipReason });
      return;
    }

    const { template } = ctx;
    const brochure = ctx.attachBrochure ? content.project : null;
    const message = await this.prisma.whatsAppMessage.create({
      data: {
        organizationId: broadcast.organizationId,
        integrationId: integration.id,
        leadId: lead.id,
        direction: WhatsAppMessageDirection.OUTBOUND,
        fromPhone: integration.displayPhoneNumber ?? integration.phoneNumberId,
        toPhone: content.to,
        messageType: 'template',
        textBody: renderTemplateText(template, content.values),
        mediaMimeType: brochure?.brochureMimeType ?? undefined,
        mediaFileName: brochure?.brochureFileName ?? undefined,
        phoneNumberId: integration.phoneNumberId,
        status: WhatsAppMessageStatus.QUEUED,
        sentByUserId: broadcast.createdById,
      },
    });
    await finish({ toPhone: content.to, message: { connect: { id: message.id } } });

    const fail = async (errorMessage: string, errorCode?: number) => {
      await this.prisma.whatsAppMessage.update({
        where: { id: message.id },
        data: { status: WhatsAppMessageStatus.FAILED, errorCode: errorCode != null ? String(errorCode) : undefined, errorMessage },
      });
      await finish({ status: WhatsAppBroadcastRecipientStatus.FAILED, errorMessage });
    };

    let headerMedia: HeaderMedia | null = null;
    if (brochure && template.brochureSlot) {
      try {
        headerMedia = {
          slot: template.brochureSlot,
          mediaId: await this.brochureMediaId(brochure, integration, accessToken, mediaByProject),
          fileName: brochure.brochureFileName ?? undefined,
        };
      } catch (err) {
        await fail(`The brochure of “${brochure.name}” couldn’t be uploaded to WhatsApp: ${(err as Error).message}`);
        return;
      }
    }

    const components = buildTemplateComponents(template, content.values, headerMedia);
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.metaClient.sendTemplateWithComponents(integration.phoneNumberId, accessToken, content.to, {
          name: template.name,
          languageCode: template.language,
          components,
        });
        const sentAt = new Date();
        await this.prisma.whatsAppMessage.update({
          where: { id: message.id },
          data: { waMessageId: result.messages?.[0]?.id, status: WhatsAppMessageStatus.SENT, waTimestamp: sentAt },
        });
        await finish({ status: WhatsAppBroadcastRecipientStatus.SENT, sentAt });
        await this.updateLeadAfterFollowUp(broadcast, lead, sentAt);
        return;
      } catch (err) {
        const metaErr = err instanceof MetaApiError ? err : null;
        if (metaErr?.code === THROUGHPUT_META_CODE && attempt < 4) {
          await sleep(2000 * attempt);
          continue;
        }
        if (!metaErr && attempt < 2) {
          await sleep(2000); // network hiccup — one more try
          continue;
        }

        const reason = metaErr?.message ?? `Could not reach WhatsApp: ${(err as Error).message}`;
        await fail(reason, metaErr?.code);
        if (metaErr && String(metaErr.code) === META_USER_STOPPED_MARKETING) {
          await this.prisma.lead.update({
            where: { id: lead.id },
            data: { whatsappOptedOut: true, whatsappOptedOutAt: new Date() },
          });
        }
        if (!metaErr || (metaErr.code != null && FATAL_META_CODES.has(metaErr.code))) {
          throw new StopBroadcast(reason);
        }
        return;
      }
    }
  }

  private brochureMediaId(
    project: ContentProject,
    integration: WhatsAppIntegration,
    accessToken: string,
    cache: Map<string, Promise<string>>,
  ): Promise<string> {
    let pending = cache.get(project.id);
    if (!pending) {
      pending = (async () => {
        const file = await this.brochureStorage.open(project.brochureStorageKey!);
        if ('missing' in file) throw new Error('the brochure file is missing on the server — upload it again');
        const chunks: Buffer[] = [];
        for await (const chunk of file.stream) chunks.push(chunk as Buffer);
        const { id } = await this.metaClient.uploadMedia(integration.phoneNumberId, accessToken, {
          buffer: Buffer.concat(chunks),
          mimeType: project.brochureMimeType ?? 'application/pdf',
          fileName: project.brochureFileName ?? `${project.name}.pdf`,
        });
        return id;
      })();
      cache.set(project.id, pending);
    }
    return pending;
  }

  /**
   * A sent follow-up counts as contact: last contacted = now, and the next
   * follow-up date moves ahead if the sender chose so — with its task in the
   * assignee's My To-Do, as when the date is set on the lead. A lead that
   * hadn't got further moves to "WhatsApp details sent" when the project
   * brochure went with it, else to "Follow-up sent". Leads at a later stage
   * (site visit, negotiation…) keep their stage, and "WhatsApp details sent"
   * never steps back to "Follow-up sent".
   */
  private async updateLeadAfterFollowUp(
    broadcast: WhatsAppBroadcast & { createdBy: { email: string } },
    lead: { id: string; status: LeadStatus; progressStage: LeadProgressStage | null },
    sentAt: Date,
  ): Promise<void> {
    const stage = broadcast.attachBrochure ? LeadProgressStage.WHATSAPP_DETAILS_SENT : LeadProgressStage.FOLLOW_UP_SENT;
    const earlierStages: (LeadProgressStage | null)[] = broadcast.attachBrochure
      ? [null, LeadProgressStage.CONTACTED, LeadProgressStage.FOLLOW_UP_SENT]
      : [null, LeadProgressStage.CONTACTED];
    const moveStage =
      lead.status === LeadStatus.ASSIGNED ||
      (lead.status === LeadStatus.IN_PROGRESS && earlierStages.includes(lead.progressStage));
    const nextFollowUpAt = broadcast.nextFollowUpInDays
      ? new Date(sentAt.getTime() + broadcast.nextFollowUpInDays * DAY_MS)
      : null;

    const updated = await this.prisma.lead.update({
      where: { id: lead.id },
      data: {
        lastContactedAt: sentAt,
        ...(nextFollowUpAt ? { nextFollowUpAt } : {}),
        ...(moveStage ? { status: LeadStatus.IN_PROGRESS, progressStage: stage, progressStageNote: null } : {}),
      },
      select: { id: true, organizationId: true, fullName: true, phone: true, leadNumber: true, assignedToId: true },
    });

    if (nextFollowUpAt) {
      try {
        await this.autoTasks.sync(TaskType.FOLLOW_UP, updated, broadcast.createdById, nextFollowUpAt);
      } catch (error) {
        // The message went out; a missing To-Do task must not mark it failed.
        this.logger.warn(`Could not update the follow-up task of lead ${lead.id}: ${error}`);
      }
    }

    const statusChanged = moveStage && lead.status !== LeadStatus.IN_PROGRESS;
    const details = [
      statusChanged
        ? `status changed from ${lead.status} to IN_PROGRESS (stage: ${stage})`
        : moveStage
          ? `stage set to ${stage}`
          : null,
      nextFollowUpAt ? `next follow-up in ${broadcast.nextFollowUpInDays} day(s)` : null,
    ].filter(Boolean);

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: moveStage ? LeadActivityType.STATUS_UPDATED : LeadActivityType.NOTE_ADDED,
        description: `WhatsApp follow-up “${broadcast.templateName}” sent by ${broadcast.createdBy.email}${
          details.length ? ` — ${details.join(', ')}` : ''
        }`,
        performedById: broadcast.createdById,
        metadata: {
          broadcastId: broadcast.id,
          template: broadcast.templateName,
          ...(moveStage
            ? { previousStatus: lead.status, newStatus: LeadStatus.IN_PROGRESS, progressStage: stage }
            : {}),
          ...(nextFollowUpAt ? { nextFollowUpAt: nextFollowUpAt.toISOString() } : {}),
        },
      },
    });
  }
}
