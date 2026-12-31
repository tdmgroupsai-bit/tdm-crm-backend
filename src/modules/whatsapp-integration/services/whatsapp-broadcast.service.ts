import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  UserRole,
  WhatsAppBroadcastRecipientStatus,
  WhatsAppBroadcastStatus,
  WhatsAppIntegration,
  WhatsAppIntegrationStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { isOrgWide, teamUserIds } from '../../../common/access/access.util';
import { MetaApiError, MetaWhatsAppClientService } from './meta-whatsapp-client.service';
import { FollowUpLeadsService } from './follow-up-leads.service';
import { WhatsAppBroadcastSenderService } from './whatsapp-broadcast-sender.service';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import {
  BroadcastRecipientsQueryDto,
  CreateFollowUpBroadcastDto,
  ListBroadcastsQueryDto,
  PARAMETER_SOURCES,
} from '../dto/follow-ups.dto';
import {
  CONTENT_PROJECT_SELECT,
  ContentContext,
  LEAD_CONTENT_SELECT,
  leadContent,
  ParameterSetting,
} from '../utils/follow-up-content.util';
import {
  describeTemplate,
  renderTemplateText,
  requiredParameterKeys,
  TemplateDescriptor,
} from '../utils/whatsapp-template.util';

const PRIVILEGED: UserRole[] = [UserRole.SUPER_ADMIN, UserRole.ADMIN];

interface PlannedRecipient {
  leadId: string;
  leadName: string;
  toPhone: string | null;
  skipReason: string | null;
  text: string | null;
}

interface BroadcastStats {
  total: number;
  pending: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  skipped: number;
  replied: number;
}

const EMPTY_STATS: BroadcastStats = { total: 0, pending: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, replied: 0 };

const BROADCAST_SELECT = {
  id: true,
  templateName: true,
  templateLanguage: true,
  templateCategory: true,
  templateBody: true,
  attachBrochure: true,
  nextFollowUpInDays: true,
  status: true,
  lastError: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  createdById: true,
  project: { select: { id: true, name: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.WhatsAppBroadcastSelect;

/**
 * The Follow-ups page's sending side: approved templates, a preview of who
 * gets what, queueing the follow-up, and its history with delivery stats.
 */
@Injectable()
export class WhatsAppBroadcastService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly metaClient: MetaWhatsAppClientService,
    private readonly followUpLeads: FollowUpLeadsService,
    private readonly sender: WhatsAppBroadcastSenderService,
    private readonly templateLibrary: WhatsAppTemplatesService,
  ) {}

  /**
   * Every approved template, with what it needs filled in — usable ones
   * first. Templates made in the CRM carry how their blanks are filled
   * (crmDefaults), so the send window starts from those.
   */
  async listTemplates(actor: AuthenticatedUser) {
    const integration = await this.connectedIntegration(actor.organizationId);
    const [templates, defaults] = await Promise.all([
      this.fetchTemplates(integration),
      this.templateLibrary.sendingDefaults(actor.organizationId),
    ]);
    return templates
      .map((t) => ({ ...t, crmDefaults: defaults.get(`${t.name}|${t.language}`) ?? null }))
      .sort(
      (a, b) => Number(b.supported) - Number(a.supported) || a.name.localeCompare(b.name) || a.language.localeCompare(b.language),
    );
  }

  /** Who would get the follow-up and who would be left out (and why), with sample messages. Sends nothing. */
  async preview(actor: AuthenticatedUser, dto: CreateFollowUpBroadcastDto) {
    const { template, recipients } = await this.plan(actor, dto);
    const sendable = recipients.filter((r) => !r.skipReason);

    const skipped = new Map<string, number>();
    for (const r of recipients) if (r.skipReason) skipped.set(r.skipReason, (skipped.get(r.skipReason) ?? 0) + 1);

    return {
      template,
      total: recipients.length,
      willSend: sendable.length,
      skipped: [...skipped.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      samples: sendable.slice(0, 3).map((r) => ({ leadId: r.leadId, leadName: r.leadName, toPhone: r.toPhone, text: r.text })),
    };
  }

  /** Saves the follow-up with its recipient list and starts sending in the background. */
  async create(actor: AuthenticatedUser, dto: CreateFollowUpBroadcastDto) {
    const { template, recipients, parameters } = await this.plan(actor, dto);
    if (!recipients.some((r) => !r.skipReason)) {
      throw new BadRequestException('None of the chosen leads can get this follow-up — check the preview for the reasons');
    }

    const broadcast = await this.prisma.$transaction(
      async (tx) => {
        const created = await tx.whatsAppBroadcast.create({
          data: {
            organizationId: actor.organizationId,
            createdById: actor.userId,
            templateName: template.name,
            templateLanguage: template.language,
            templateCategory: template.category,
            templateBody: template.body,
            template: template as unknown as Prisma.InputJsonValue,
            parameters: parameters as unknown as Prisma.InputJsonValue,
            attachBrochure: dto.attachBrochure,
            projectId: dto.projectId ?? null,
            nextFollowUpInDays: dto.nextFollowUpInDays ?? null,
          },
        });
        for (let i = 0; i < recipients.length; i += 1000) {
          await tx.whatsAppBroadcastRecipient.createMany({
            data: recipients.slice(i, i + 1000).map((r) => ({
              broadcastId: created.id,
              leadId: r.leadId,
              toPhone: r.toPhone,
              status: r.skipReason ? WhatsAppBroadcastRecipientStatus.SKIPPED : WhatsAppBroadcastRecipientStatus.PENDING,
              skipReason: r.skipReason,
            })),
          });
        }
        return created;
      },
      { timeout: 60_000 },
    );

    this.sender.kick(broadcast.id);
    return this.get(actor, broadcast.id);
  }

  async list(actor: AuthenticatedUser, query: ListBroadcastsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where = this.visibleBroadcasts(actor);
    const [total, rows] = await Promise.all([
      this.prisma.whatsAppBroadcast.count({ where }),
      this.prisma.whatsAppBroadcast.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: BROADCAST_SELECT,
      }),
    ]);
    const stats = await this.stats(rows.map((r) => r.id));
    return {
      items: rows.map((r) => ({ ...r, stats: stats.get(r.id) ?? EMPTY_STATS })),
      total,
      page,
      pageSize,
    };
  }

  async get(actor: AuthenticatedUser, id: string) {
    const broadcast = await this.prisma.whatsAppBroadcast.findFirst({
      where: { AND: [this.visibleBroadcasts(actor), { id }] },
      select: { ...BROADCAST_SELECT, template: true },
    });
    if (!broadcast) throw new NotFoundException('Follow-up not found');
    const stats = await this.stats([id]);
    return { ...broadcast, stats: stats.get(id) ?? EMPTY_STATS };
  }

  /** Every lead in the follow-up with how it went — optionally only one status. */
  async recipients(actor: AuthenticatedUser, id: string, query: BroadcastRecipientsQueryDto) {
    await this.get(actor, id);
    const rows = await this.prisma.whatsAppBroadcastRecipient.findMany({
      where: { broadcastId: id, ...(query.status ? { status: query.status } : {}) },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        status: true,
        skipReason: true,
        errorMessage: true,
        toPhone: true,
        sentAt: true,
        lead: { select: { id: true, fullName: true, leadNumber: true, phone: true } },
        message: { select: { status: true, errorMessage: true } },
      },
    });

    const replied = new Set(
      (
        await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT r.id FROM whatsapp_broadcast_recipients r
          WHERE r."broadcastId" = ${id} AND r."sentAt" IS NOT NULL
            AND EXISTS (SELECT 1 FROM whatsapp_messages i
                        WHERE i."leadId" = r."leadId" AND i.direction = 'INBOUND' AND i."createdAt" > r."sentAt")`
      ).map((r) => r.id),
    );

    return rows.map(({ message, ...r }) => ({
      ...r,
      messageStatus: message?.status ?? null,
      // Meta can still fail a message after accepting it (e.g. number not on WhatsApp).
      errorMessage: r.errorMessage ?? message?.errorMessage ?? null,
      replied: replied.has(r.id),
    }));
  }

  /** Stops a follow-up that is still sending: leads not reached yet are left out. */
  async cancel(actor: AuthenticatedUser, id: string) {
    // Whoever can see it can stop it: the sender, their Manager, an Admin.
    const broadcast = await this.get(actor, id);
    if (broadcast.status !== WhatsAppBroadcastStatus.QUEUED && broadcast.status !== WhatsAppBroadcastStatus.SENDING) {
      throw new BadRequestException('This follow-up has already finished');
    }
    await this.prisma.$transaction([
      this.prisma.whatsAppBroadcast.update({
        where: { id },
        data: { status: WhatsAppBroadcastStatus.CANCELLED, completedAt: new Date() },
      }),
      this.prisma.whatsAppBroadcastRecipient.updateMany({
        where: { broadcastId: id, status: WhatsAppBroadcastRecipientStatus.PENDING },
        data: { status: WhatsAppBroadcastRecipientStatus.SKIPPED, skipReason: 'Stopped before it was sent' },
      }),
    ]);
    return this.get(actor, id);
  }

  // ---------------------------------------------------------------------------

  /** Checks the request against the template and works out each lead's message. */
  private async plan(actor: AuthenticatedUser, dto: CreateFollowUpBroadcastDto) {
    const integration = await this.connectedIntegration(actor.organizationId);
    const template = (await this.fetchTemplates(integration)).find(
      (t) => t.name === dto.templateName && t.language === dto.templateLanguage,
    );
    if (!template) {
      throw new BadRequestException(`Template “${dto.templateName}” (${dto.templateLanguage}) isn’t approved on your WhatsApp account`);
    }
    if (!template.supported) throw new BadRequestException(template.unsupportedReason ?? 'This template can’t be used here');

    if (dto.attachBrochure && !template.brochureSlot) {
      throw new BadRequestException(
        'This template has no document or picture at the top, so it can’t carry the brochure — choose a template made for brochures, or turn off “Attach brochure”',
      );
    }
    if (!dto.attachBrochure && template.brochureSlot) {
      throw new BadRequestException(
        `This template needs a ${template.brochureSlot === 'DOCUMENT' ? 'PDF' : 'picture'} at the top — turn on “Attach brochure”`,
      );
    }

    const parameters: Record<string, ParameterSetting> = {};
    for (const key of requiredParameterKeys(template)) {
      const setting = dto.parameters?.[key];
      const variable = key.split(':')[1];
      if (!setting || !PARAMETER_SOURCES.includes(setting.source)) {
        throw new BadRequestException(`Choose what to fill {{${variable}}} with`);
      }
      const text = typeof setting.text === 'string' ? setting.text.slice(0, 300) : undefined;
      if (setting.source === 'CUSTOM' && !text?.trim()) {
        throw new BadRequestException(`Type the text for {{${variable}}}`);
      }
      parameters[key] = { source: setting.source, ...(text?.trim() ? { text } : {}) };
    }

    const fixedProject = dto.projectId
      ? await this.prisma.project.findFirst({
          where: { id: dto.projectId, organizationId: actor.organizationId },
          select: CONTENT_PROJECT_SELECT,
        })
      : null;
    if (dto.projectId && !fixedProject) throw new NotFoundException('Project not found');

    const [sender, organization] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: actor.userId }, select: { firstName: true, lastName: true } }),
      this.prisma.organization.findUnique({ where: { id: actor.organizationId }, select: { name: true } }),
    ]);
    const ctx: ContentContext = {
      template,
      parameters,
      attachBrochure: dto.attachBrochure,
      fixedProject,
      senderName: sender ? `${sender.firstName} ${sender.lastName}`.trim() : '',
      organizationName: organization?.name ?? '',
    };

    const leadIds = await this.followUpLeads.resolveSelection(actor, dto.selection);
    const recipients: PlannedRecipient[] = [];
    const numbersTaken = new Set<string>();
    for (let i = 0; i < leadIds.length; i += 500) {
      const leads = await this.prisma.lead.findMany({
        where: { id: { in: leadIds.slice(i, i + 500) } },
        select: LEAD_CONTENT_SELECT,
      });
      for (const lead of leads) {
        const content = leadContent(ctx, lead);
        if ('skipReason' in content) {
          recipients.push({ leadId: lead.id, leadName: lead.fullName, toPhone: null, skipReason: content.skipReason, text: null });
        } else if (numbersTaken.has(content.to)) {
          recipients.push({
            leadId: lead.id,
            leadName: lead.fullName,
            toPhone: content.to,
            skipReason: 'Same number as another lead in this follow-up',
            text: null,
          });
        } else {
          numbersTaken.add(content.to);
          recipients.push({
            leadId: lead.id,
            leadName: lead.fullName,
            toPhone: content.to,
            skipReason: null,
            text: renderTemplateText(template, content.values),
          });
        }
      }
    }

    return { template, recipients, parameters };
  }

  private async fetchTemplates(integration: WhatsAppIntegration): Promise<TemplateDescriptor[]> {
    const accessToken = this.encryption.decrypt(integration.accessTokenEncrypted);
    try {
      return (await this.metaClient.listAllApprovedTemplates(integration.wabaId, accessToken)).map(describeTemplate);
    } catch (err) {
      throw new BadRequestException(
        `Could not load templates from WhatsApp: ${err instanceof MetaApiError ? err.message : 'request failed'}`,
      );
    }
  }

  private async connectedIntegration(organizationId: string): Promise<WhatsAppIntegration> {
    const integration = await this.prisma.whatsAppIntegration.findUnique({ where: { organizationId } });
    if (!integration || !integration.isActive || integration.status !== WhatsAppIntegrationStatus.CONNECTED) {
      throw new BadRequestException(
        'WhatsApp Business is not connected for your organization — an Admin connects it under Integrations',
      );
    }
    return integration;
  }

  /**
   * The MD / a system admin see every follow-up in the org; everyone else the
   * ones sent by themselves or anyone below them in the reporting tree.
   */
  private visibleBroadcasts(actor: AuthenticatedUser): Prisma.WhatsAppBroadcastWhereInput {
    const base = { organizationId: actor.organizationId };
    if (actor.access) {
      return isOrgWide(actor) ? base : { ...base, createdById: { in: teamUserIds(actor) } };
    }
    // Actors without an access profile (jobs, tests): the old role rule.
    if (PRIVILEGED.includes(actor.role)) return base;
    if (actor.role === UserRole.MANAGER) {
      return { ...base, OR: [{ createdById: actor.userId }, { createdBy: { managerId: actor.userId } }] };
    }
    return { ...base, createdById: actor.userId };
  }

  private async stats(ids: string[]): Promise<Map<string, BroadcastStats>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.$queryRaw<
      { broadcastId: string; total: bigint; pending: bigint; sent: bigint; delivered: bigint; read: bigint; failed: bigint; skipped: bigint; replied: bigint }[]
    >`
      SELECT r."broadcastId",
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE r.status IN ('PENDING', 'SENDING')) AS pending,
        COUNT(*) FILTER (WHERE r.status = 'SENT' AND (m.status IS NULL OR m.status <> 'FAILED')) AS sent,
        COUNT(*) FILTER (WHERE m.status IN ('DELIVERED', 'READ')) AS delivered,
        COUNT(*) FILTER (WHERE m.status = 'READ') AS read,
        COUNT(*) FILTER (WHERE r.status = 'FAILED' OR (r.status = 'SENT' AND m.status = 'FAILED')) AS failed,
        COUNT(*) FILTER (WHERE r.status = 'SKIPPED') AS skipped,
        COUNT(*) FILTER (WHERE r."sentAt" IS NOT NULL AND EXISTS (
          SELECT 1 FROM whatsapp_messages i
          WHERE i."leadId" = r."leadId" AND i.direction = 'INBOUND' AND i."createdAt" > r."sentAt")) AS replied
      FROM whatsapp_broadcast_recipients r
      LEFT JOIN whatsapp_messages m ON m.id = r."messageId"
      WHERE r."broadcastId" IN (${Prisma.join(ids)})
      GROUP BY r."broadcastId"`;
    return new Map(
      rows.map((r) => [
        r.broadcastId,
        {
          total: Number(r.total),
          pending: Number(r.pending),
          sent: Number(r.sent),
          delivered: Number(r.delivered),
          read: Number(r.read),
          failed: Number(r.failed),
          skipped: Number(r.skipped),
          replied: Number(r.replied),
        },
      ]),
    );
  }
}
