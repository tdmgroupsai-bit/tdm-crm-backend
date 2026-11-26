import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import {
  NotificationType,
  Prisma,
  WhatsAppIntegration,
  WhatsAppIntegrationStatus,
  WhatsAppTemplate,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { BrochureStorageService } from '../../user-integration/org_specific_admin/services/brochure-storage.service';
import { MetaApiError, MetaWhatsAppClientService } from './meta-whatsapp-client.service';
import { WhatsAppTemplateDraftDto } from '../dto/whatsapp-templates.dto';
import { describeTemplate, MetaTemplate } from '../utils/whatsapp-template.util';
import {
  buildTemplateSubmissionComponents,
  usedVariables,
  validateTemplateDraft,
} from '../utils/template-draft.util';
import { MAX_HEADER_IMAGE_BYTES } from '../utils/follow-up-content.util';

/** Statuses where Meta hasn't decided yet — re-checked on a timer. */
const AWAITING_REVIEW = ['PENDING', 'IN_APPEAL'];
/** Only these can be edited and sent back for review. */
const EDITABLE = ['REJECTED', 'PAUSED'];

const STATUS_NEWS: Record<string, { title: string; message: (t: WhatsAppTemplate, reason: string | null) => string }> = {
  APPROVED: {
    title: 'WhatsApp template approved',
    message: (t) => `“${t.name}” (${t.language}) is approved — you can send it from Follow-ups now.`,
  },
  REJECTED: {
    title: 'WhatsApp template rejected',
    message: (t, reason) =>
      `“${t.name}” (${t.language}) was rejected by WhatsApp${reason ? `: ${reason}` : ''}. Edit it and resubmit from Follow-ups → Templates.`,
  },
  PAUSED: {
    title: 'WhatsApp template paused',
    message: (t) => `WhatsApp paused “${t.name}” (${t.language}) because people reported or blocked it. It can’t be sent for now.`,
  },
  DISABLED: {
    title: 'WhatsApp template disabled',
    message: (t, reason) => `WhatsApp disabled “${t.name}” (${t.language})${reason ? `: ${reason}` : ''}. It can’t be sent any more.`,
  },
};

/** Meta's rejected_reason codes in plain words. */
const REASON_TEXT: Record<string, string> = {
  ABUSIVE_CONTENT: 'the wording looks abusive or misleading',
  INVALID_FORMAT: 'the format is wrong (check the blanks and their examples)',
  PROMOTIONAL: 'it is promotional, so it must be filed as Marketing',
  TAG_CONTENT_MISMATCH: 'the wording doesn’t match the chosen category',
  SCAM: 'it looks like a scam to WhatsApp',
  INCORRECT_CATEGORY: 'it was filed under the wrong category',
};

function reasonText(reason: string | null | undefined): string | null {
  if (!reason || reason === 'NONE') return null;
  return REASON_TEXT[reason] ?? reason.toLowerCase().replace(/_/g, ' ');
}

/** "REINSTATED" means approved again; everything else is kept as Meta says it. */
const normalizeStatus = (s: string | undefined | null) => (s?.toUpperCase() === 'REINSTATED' ? 'APPROVED' : (s ?? 'PENDING').toUpperCase());

interface TemplateWebhookValue {
  event?: string;
  message_template_id?: string | number;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string;
  new_category?: string;
}

/**
 * The Templates tab: Admins write WhatsApp message templates in the CRM, the
 * CRM submits them to Meta for approval, and tracks Meta's verdict (webhook
 * first, a timed re-check as the safety net). Approved ones are what the
 * Follow-ups page sends.
 */
@Injectable()
export class WhatsAppTemplatesService {
  private readonly logger = new Logger(WhatsAppTemplatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly metaClient: MetaWhatsAppClientService,
    private readonly brochureStorage: BrochureStorageService,
  ) {}

  /**
   * Every template on the WhatsApp account, whatever its status — the CRM's
   * own (with who submitted it and how its blanks are filled) and ones made
   * in WhatsApp Manager. Also brings the CRM's statuses up to date.
   */
  async list(actor: AuthenticatedUser) {
    const integration = await this.connectedIntegration(actor.organizationId);
    const local = await this.prisma.whatsAppTemplate.findMany({
      where: { organizationId: actor.organizationId },
      include: { submittedBy: { select: { id: true, firstName: true, lastName: true } } },
    });

    let meta: MetaTemplate[] | null = null;
    let metaError: string | null = null;
    try {
      meta = await this.metaClient.listTemplates(integration.wabaId, this.token(integration));
    } catch (err) {
      metaError = `Could not reach WhatsApp to refresh statuses: ${err instanceof MetaApiError ? err.message : 'request failed'}`;
    }

    if (meta) {
      for (const row of local) {
        const m = meta.find((t) => t.id === row.metaTemplateId);
        if (m) Object.assign(row, await this.applyStatus(row, m.status, m.rejected_reason, m.category));
      }
    }

    const crmView = (row: (typeof local)[number]) => ({
      id: row.id,
      submittedBy: row.submittedBy,
      submittedAt: row.submittedAt,
      approvedAt: row.approvedAt,
      statusUpdatedAt: row.statusUpdatedAt,
      requestedCategory: row.category,
      headerType: row.headerType,
      headerText: row.headerText,
      body: row.body,
      footer: row.footer,
      buttons: row.buttons,
      variables: row.variables,
      sampleProjectId: row.sampleProjectId,
    });

    const items = meta
      ? [
          ...meta.map((m) => {
            const row = local.find((r) => r.metaTemplateId === m.id);
            return {
              metaTemplateId: m.id ?? null,
              name: m.name,
              language: m.language,
              category: m.category ?? row?.category ?? null,
              status: normalizeStatus(m.status),
              rejectionReason: reasonText(m.rejected_reason),
              template: describeTemplate(m),
              crm: row ? crmView(row) : null,
              missingOnWhatsApp: false,
            };
          }),
          // Submitted from the CRM but no longer on the account (deleted in WhatsApp Manager).
          ...local
            .filter((r) => !meta!.some((m) => m.id === r.metaTemplateId))
            .map((row) => ({
              metaTemplateId: row.metaTemplateId,
              name: row.name,
              language: row.language,
              category: row.metaCategory ?? row.category,
              status: 'DELETED',
              rejectionReason: null,
              template: null,
              crm: crmView(row),
              missingOnWhatsApp: true,
            })),
        ]
      : local.map((row) => ({
          metaTemplateId: row.metaTemplateId,
          name: row.name,
          language: row.language,
          category: row.metaCategory ?? row.category,
          status: row.status,
          rejectionReason: row.rejectionReason,
          template: null,
          crm: crmView(row),
          missingOnWhatsApp: false,
        }));

    const order = (s: string) => (AWAITING_REVIEW.includes(s) ? 0 : s === 'REJECTED' ? 1 : s === 'APPROVED' ? 2 : 3);
    items.sort((a, b) => order(a.status) - order(b.status) || a.name.localeCompare(b.name) || a.language.localeCompare(b.language));
    return { items, metaError };
  }

  /** Checks the draft, uploads the sample brochure if it has one, and submits it to Meta for review. */
  async create(actor: AuthenticatedUser, dto: WhatsAppTemplateDraftDto) {
    this.assertValid(dto);
    const integration = await this.connectedIntegration(actor.organizationId);
    const existing = await this.prisma.whatsAppTemplate.findUnique({
      where: { organizationId_name_language: { organizationId: actor.organizationId, name: dto.name, language: dto.language } },
    });
    if (existing) {
      throw new BadRequestException(`A template called “${dto.name}” in this language already exists — pick another name`);
    }

    const accessToken = this.token(integration);
    const sampleHandle = await this.sampleHandle(actor, dto, accessToken);
    let result: { id: string; status?: string; category?: string };
    try {
      result = await this.metaClient.createTemplate(integration.wabaId, accessToken, {
        name: dto.name,
        language: dto.language,
        category: dto.category,
        parameter_format: 'NAMED',
        components: buildTemplateSubmissionComponents(dto, sampleHandle),
      });
    } catch (err) {
      throw new BadRequestException(`WhatsApp didn’t accept the template: ${this.metaMessage(err)}`);
    }

    const status = normalizeStatus(result.status);
    const now = new Date();
    const row = await this.prisma.whatsAppTemplate.create({
      data: {
        organizationId: actor.organizationId,
        metaTemplateId: String(result.id),
        name: dto.name,
        language: dto.language,
        category: dto.category,
        metaCategory: result.category ?? null,
        status,
        statusUpdatedAt: now,
        approvedAt: status === 'APPROVED' ? now : null,
        ...this.draftColumns(dto),
        submittedById: actor.userId,
      },
    });
    return row;
  }

  /** Edits a rejected or paused template and sends it back to Meta for review. Name and language stay. */
  async resubmit(actor: AuthenticatedUser, id: string, dto: WhatsAppTemplateDraftDto) {
    const row = await this.prisma.whatsAppTemplate.findFirst({ where: { id, organizationId: actor.organizationId } });
    if (!row) throw new NotFoundException('Template not found');
    if (!EDITABLE.includes(row.status)) {
      throw new BadRequestException('Only rejected or paused templates can be edited — make a new template instead');
    }
    const draft = { ...dto, name: row.name, language: row.language };
    this.assertValid(draft);

    const integration = await this.connectedIntegration(actor.organizationId);
    const accessToken = this.token(integration);
    const sampleHandle = await this.sampleHandle(actor, draft, accessToken);
    try {
      await this.metaClient.editTemplate(row.metaTemplateId!, accessToken, {
        category: draft.category,
        components: buildTemplateSubmissionComponents(draft, sampleHandle),
      });
    } catch (err) {
      throw new BadRequestException(`WhatsApp didn’t accept the changes: ${this.metaMessage(err)}`);
    }

    return this.prisma.whatsAppTemplate.update({
      where: { id: row.id },
      data: {
        category: draft.category,
        status: 'PENDING',
        rejectionReason: null,
        statusUpdatedAt: new Date(),
        ...this.draftColumns(draft),
        submittedById: actor.userId,
        submittedAt: new Date(),
      },
    });
  }

  /** Deletes a template from the WhatsApp account (made in the CRM or not). */
  async remove(actor: AuthenticatedUser, metaTemplateId: string) {
    const integration = await this.connectedIntegration(actor.organizationId);
    const accessToken = this.token(integration);
    const row = await this.prisma.whatsAppTemplate.findFirst({
      where: { organizationId: actor.organizationId, metaTemplateId },
    });

    let name = row?.name;
    if (!name) {
      const all = await this.metaClient.listTemplates(integration.wabaId, accessToken).catch(() => []);
      name = all.find((t) => t.id === metaTemplateId)?.name;
    }
    if (!name) throw new NotFoundException('Template not found on your WhatsApp account');

    try {
      await this.metaClient.deleteTemplate(integration.wabaId, accessToken, name, metaTemplateId);
    } catch (err) {
      // Already gone on Meta's side: just forget it here too.
      if (!(err instanceof MetaApiError && err.httpStatus === 404)) {
        throw new BadRequestException(`WhatsApp couldn’t delete the template: ${this.metaMessage(err)}`);
      }
    }
    if (row) await this.prisma.whatsAppTemplate.delete({ where: { id: row.id } });
    return { deleted: true, name };
  }

  /** How the CRM fills each blank of the templates it made — keyed "name|language", for the send window. */
  async sendingDefaults(organizationId: string): Promise<Map<string, Record<string, { source: string; text?: string }>>> {
    const rows = await this.prisma.whatsAppTemplate.findMany({
      where: { organizationId },
      select: { name: true, language: true, variables: true },
    });
    return new Map(
      rows.map((r) => [
        `${r.name}|${r.language}`,
        Object.fromEntries(
          Object.entries((r.variables ?? {}) as Record<string, { source: string; text?: string }>).map(([v, s]) => [
            `body:${v}`,
            { source: s.source, ...(s.text ? { text: s.text } : {}) },
          ]),
        ),
      ]),
    );
  }

  /** Meta's webhook news about templates (status and category changes). Returns a note for the event log. */
  async applyWebhookChange(integration: WhatsAppIntegration, field: string, value: TemplateWebhookValue): Promise<string> {
    const metaId = value.message_template_id != null ? String(value.message_template_id) : null;
    const row = await this.prisma.whatsAppTemplate.findFirst({
      where: {
        organizationId: integration.organizationId,
        OR: [
          ...(metaId ? [{ metaTemplateId: metaId }] : []),
          ...(value.message_template_name && value.message_template_language
            ? [{ name: value.message_template_name, language: value.message_template_language }]
            : []),
        ],
      },
    });
    if (!row) return `Template news (${field}) for "${value.message_template_name ?? metaId}" — not made in the CRM, nothing to update`;

    if (field === 'template_category_update') {
      await this.prisma.whatsAppTemplate.update({ where: { id: row.id }, data: { metaCategory: value.new_category ?? row.metaCategory } });
      return `Template "${row.name}" filed by WhatsApp as ${value.new_category}`;
    }
    if (field === 'message_template_status_update' && value.event) {
      await this.applyStatus(row, value.event, value.reason, undefined);
      return `Template "${row.name}" is now ${normalizeStatus(value.event)}`;
    }
    return `Template news (${field}) for "${row.name}" ignored`;
  }

  /** Safety net for the webhook: asks Meta about every template still waiting for review. */
  @Interval(5 * 60_000)
  async checkWaitingTemplates(): Promise<void> {
    const waiting = await this.prisma.whatsAppTemplate.findMany({
      where: { status: { in: AWAITING_REVIEW }, metaTemplateId: { not: null } },
    });
    for (const row of waiting) {
      try {
        const integration = await this.prisma.whatsAppIntegration.findUnique({ where: { organizationId: row.organizationId } });
        if (!integration || !integration.isActive || integration.status !== WhatsAppIntegrationStatus.CONNECTED) continue;
        const m = await this.metaClient.fetchTemplate(row.metaTemplateId!, this.token(integration));
        await this.applyStatus(row, m.status, m.rejected_reason, m.category);
      } catch (err) {
        this.logger.warn(`Could not check template ${row.name} (${row.language}): ${(err as Error).message}`);
      }
    }
  }

  /**
   * Saves Meta's latest word on a template; when the status really changed to
   * something people must know about, tells whoever submitted it.
   */
  private async applyStatus(
    row: WhatsAppTemplate,
    rawStatus: string | undefined,
    rawReason: string | null | undefined,
    category: string | undefined,
  ): Promise<WhatsAppTemplate> {
    const status = normalizeStatus(rawStatus);
    const reason = ['REJECTED', 'PAUSED', 'DISABLED'].includes(status) ? reasonText(rawReason) ?? row.rejectionReason : null;
    const changed = status !== row.status;
    if (!changed && reason === row.rejectionReason && (category ?? row.metaCategory) === row.metaCategory) return row;

    const now = new Date();
    const updated = await this.prisma.whatsAppTemplate.update({
      where: { id: row.id },
      data: {
        status,
        rejectionReason: reason,
        metaCategory: category ?? row.metaCategory,
        ...(changed ? { statusUpdatedAt: now } : {}),
        ...(status === 'APPROVED' && !row.approvedAt ? { approvedAt: now } : {}),
      },
    });

    const news = changed ? STATUS_NEWS[status] : undefined;
    if (news) {
      await this.prisma.notification.create({
        data: {
          organizationId: row.organizationId,
          userId: row.submittedById,
          type: NotificationType.GENERIC,
          title: news.title,
          message: news.message(row, reason),
        },
      });
    }
    return updated;
  }

  // ---------------------------------------------------------------------------

  private assertValid(dto: WhatsAppTemplateDraftDto) {
    const problems = validateTemplateDraft(dto);
    if (problems.length) throw new BadRequestException(problems.join(' · '));
  }

  private draftColumns(dto: WhatsAppTemplateDraftDto) {
    return {
      headerType: dto.headerType,
      headerText: dto.headerType === 'TEXT' ? dto.headerText?.trim() ?? null : null,
      body: dto.body.trim(),
      footer: dto.footer?.trim() || null,
      buttons: (dto.buttons ?? []) as unknown as Prisma.InputJsonValue,
      variables: usedVariables(dto) as unknown as Prisma.InputJsonValue,
      sampleProjectId: dto.headerType === 'DOCUMENT' || dto.headerType === 'IMAGE' ? dto.sampleProjectId ?? null : null,
    };
  }

  /** Uploads the chosen project's brochure to Meta as the template's sample header file. */
  private async sampleHandle(actor: AuthenticatedUser, dto: WhatsAppTemplateDraftDto, accessToken: string): Promise<string | null> {
    if (dto.headerType !== 'DOCUMENT' && dto.headerType !== 'IMAGE') return null;
    const project = await this.prisma.project.findFirst({
      where: { id: dto.sampleProjectId, organizationId: actor.organizationId },
      select: { name: true, brochureStorageKey: true, brochureFileName: true, brochureMimeType: true, brochureSizeBytes: true },
    });
    if (!project) throw new NotFoundException('Project not found');
    if (!project.brochureStorageKey) throw new BadRequestException(`“${project.name}” has no brochure to use as the sample`);
    if (dto.headerType === 'DOCUMENT' && project.brochureMimeType !== 'application/pdf') {
      throw new BadRequestException(`The brochure of “${project.name}” isn’t a PDF — pick a project with a PDF brochure, or choose a picture header`);
    }
    if (dto.headerType === 'IMAGE') {
      if (!['image/jpeg', 'image/png'].includes(project.brochureMimeType ?? '')) {
        throw new BadRequestException(`The brochure of “${project.name}” isn’t a JPG or PNG picture — pick another project, or choose a PDF header`);
      }
      if ((project.brochureSizeBytes ?? 0) > MAX_HEADER_IMAGE_BYTES) {
        throw new BadRequestException(`The brochure of “${project.name}” is over 5 MB, too big for a WhatsApp picture`);
      }
    }

    const file = await this.brochureStorage.open(project.brochureStorageKey);
    if ('missing' in file) throw new BadRequestException(`The brochure file of “${project.name}” is missing on the server — upload it again`);
    const chunks: Buffer[] = [];
    for await (const chunk of file.stream) chunks.push(chunk as Buffer);

    try {
      const appId = await this.metaClient.resolveAppId(accessToken);
      return await this.metaClient.uploadTemplateSample(appId, accessToken, {
        buffer: Buffer.concat(chunks),
        mimeType: project.brochureMimeType!,
        fileName: project.brochureFileName ?? `${project.name}${dto.headerType === 'DOCUMENT' ? '.pdf' : '.jpg'}`,
      });
    } catch (err) {
      throw new BadRequestException(`The sample brochure couldn’t be uploaded to WhatsApp: ${this.metaMessage(err)}`);
    }
  }

  private metaMessage(err: unknown): string {
    return err instanceof MetaApiError ? err.message : `request failed (${(err as Error).message})`;
  }

  private token(integration: WhatsAppIntegration): string {
    return this.encryption.decrypt(integration.accessTokenEncrypted);
  }

  private async connectedIntegration(organizationId: string): Promise<WhatsAppIntegration> {
    const integration = await this.prisma.whatsAppIntegration.findUnique({ where: { organizationId } });
    if (!integration || !integration.isActive || integration.status !== WhatsAppIntegrationStatus.CONNECTED) {
      throw new BadRequestException('WhatsApp Business is not connected for your organization — connect it under Integrations');
    }
    return integration;
  }
}
