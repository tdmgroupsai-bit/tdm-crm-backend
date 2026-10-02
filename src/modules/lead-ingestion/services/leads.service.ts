import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Lead,
  LeadActivityType,
  LeadIntakeChannel,
  LeadProgressStage,
  LeadSource,
  LeadStatus,
  LeadTemperature,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadVisibilityWhere, managerLeadScope } from '../../../common/utils/lead-scope.util';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { UpdateLeadStatusDto } from '../dto/update-lead-status.dto';
import { UpdateLeadFollowUpDto } from '../dto/update-lead-followup.dto';
import { UpdateLeadDetailsDto } from '../dto/update-lead-details.dto';
import { allocationPoolFor, LeadAllocationService } from './lead-allocation.service';
import { alternatePhoneFields, formatLeadNumber, formatSourceLabel, LeadDedupService, normalizePhone } from './lead-dedup.service';
import { LeadChangeActor, LeadFieldChange, LeadNotificationsService } from './lead-notifications.service';

/**
 * Leads someone keyed in by hand or brought in from an Excel sheet — the
 * ones a Manager may edit and delete. Leads from before intake channels were
 * tracked count when their source is MANUAL.
 */
export function isManuallyAddedLead(lead: Pick<Lead, 'intakeChannel' | 'source'>): boolean {
  if (lead.intakeChannel === null) return lead.source === LeadSource.MANUAL;
  return lead.intakeChannel === LeadIntakeChannel.MANUAL || lead.intakeChannel === LeadIntakeChannel.BULK_UPLOAD;
}

// Who provided an Excel-uploaded lead — shown on the lead list and detail page.
const IMPORT_BATCH_SUMMARY = {
  select: {
    id: true,
    fileName: true,
    createdAt: true,
    uploadedBy: { select: { id: true, firstName: true, lastName: true, role: true } },
  },
} satisfies Prisma.LeadImportBatchDefaultArgs;

@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
    private readonly dedupService: LeadDedupService,
    private readonly leadNotifications: LeadNotificationsService,
  ) {}

  /**
   * If the phone number already belongs to a lead in the org, no new lead
   * is created: the enquiry is logged on the existing one (reopening it if
   * lost) and that lead is returned with `deduplicated: true`, so the UI can
   * point the user at it.
   */
  async createManual(
    actor: AuthenticatedUser,
    dto: CreateLeadManualDto,
  ): Promise<Lead & { deduplicated: boolean; reopened: boolean }> {
    const samePerson = await this.dedupService.findExistingByPhone(actor.organizationId, [dto.phone, ...(dto.alternatePhones ?? [])]);
    if (samePerson) {
      const { lead, reopened } = await this.dedupService.recordReEnquiry(samePerson, {
        source: LeadSource.MANUAL,
        channel: `manual entry by ${actor.email}`,
        performedById: actor.userId,
        details: { ...dto },
      });
      return { ...lead, deduplicated: true, reopened };
    }

    if (dto.projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: dto.projectId, organizationId: actor.organizationId },
      });
      if (!project) {
        throw new BadRequestException('projectId does not reference a project in your organization');
      }
    }

    let assignedToId: string | null = dto.assignedToId ?? null;

    if (assignedToId) {
      const target = await this.prisma.user.findFirst({
        where: { id: assignedToId, organizationId: actor.organizationId },
      });
      if (!target) {
        throw new BadRequestException('assignedToId does not reference a user in your organization');
      }
    } else {
      assignedToId = await this.allocationService.selectAssignee(actor.organizationId, dto.projectId ?? null);
    }

    const lead = await this.prisma.lead.create({
      data: {
        organizationId: actor.organizationId,
        source: LeadSource.MANUAL,
        fullName: dto.fullName,
        phone: dto.phone,
        phoneNormalized: normalizePhone(dto.phone),
        ...alternatePhoneFields(dto.phone, dto.alternatePhones),
        email: dto.email,
        projectId: dto.projectId,
        propertyInterest: dto.propertyInterest,
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
        intakeChannel: LeadIntakeChannel.MANUAL,
        referredByName: dto.referredByName,
        referredByEmail: dto.referredByEmail,
        referredByPhone: dto.referredByPhone,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead manually created by ${actor.email}${assignedToId ? ' and auto/manually assigned' : ''}${dto.referredByName ? ` (referred by ${dto.referredByName})` : ''}`,
        performedById: actor.userId,
        metadata: { assignedToId, referredByName: dto.referredByName ?? null },
      },
    });

    await this.leadNotifications.notifyCaptured(lead, `manual entry by ${actor.email}`, actor.userId);
    await this.leadNotifications.notifyAssigned(lead, {
      how: dto.assignedToId ? `assigned by ${actor.email}` : `auto-assigned (added manually by ${actor.email})`,
      actorId: actor.userId,
    });

    return { ...lead, deduplicated: false, reopened: false };
  }

  /**
   * Handles inbound leads from external portals (99acres, Housing.com,
   * NoBroker, etc). Caller (the controller) is responsible for verifying the
   * portal's webhook secret/API key before this method is invoked.
   *
   * Deduplicates on (source, sourceLeadId): if a lead with the same source
   * and sourceLeadId already exists, the existing record is returned
   * unchanged rather than creating a duplicate. A different enquiry from a
   * phone number already in the org is logged on that existing lead instead.
   */
  async ingestFromPortal(organizationId: string, dto: PortalIngestDto): Promise<{ lead: Lead; deduplicated: boolean }> {
    const existing = await this.prisma.lead.findUnique({
      where: { source_sourceLeadId: { source: dto.source, sourceLeadId: dto.sourceLeadId } },
    });

    if (existing) {
      return { lead: existing, deduplicated: true };
    }

    const samePerson = await this.dedupService.findExistingByPhone(organizationId, dto.phone);
    if (samePerson) {
      const { lead } = await this.dedupService.recordReEnquiry(samePerson, {
        source: dto.source,
        channel: formatSourceLabel(dto.source),
        details: { sourceLeadId: dto.sourceLeadId, fullName: dto.fullName, phone: dto.phone, email: dto.email },
      });
      return { lead, deduplicated: true };
    }

    // Portal leads are hot leads, handled by a Manager (see LeadsWebhookService.ingest).
    const assignedToId = await this.allocationService.selectManagerAssignee(organizationId);

    const lead = await this.prisma.lead.create({
      data: {
        organizationId,
        source: dto.source,
        sourceLeadId: dto.sourceLeadId,
        fullName: dto.fullName,
        phone: dto.phone,
        phoneNormalized: normalizePhone(dto.phone),
        email: dto.email,
        propertyInterest: dto.propertyInterest,
        rawPayload: dto.rawPayload as any,
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
        intakeChannel: LeadIntakeChannel.PLATFORM,
        leadTemperature: LeadTemperature.HOT,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Hot lead ingested from portal ${dto.source} (external id: ${dto.sourceLeadId})${
          assignedToId ? ' and auto-assigned to a manager' : ''
        }`,
        metadata: { assignedToId, source: dto.source, intakeChannel: LeadIntakeChannel.PLATFORM },
      },
    });

    await this.leadNotifications.notifyCaptured(lead, formatSourceLabel(dto.source));
    await this.leadNotifications.notifyAssigned(lead, {
      how: `a hot lead from ${formatSourceLabel(dto.source)} — follow it up yourself`,
    });

    return { lead, deduplicated: false };
  }

  async assign(actor: AuthenticatedUser, leadId: string, assignedToId: string): Promise<Lead> {
    if (!([UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Managers, Admins, or Super Admins can assign leads');
    }

    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: { assignedTo: { select: { firstName: true, lastName: true, managerId: true } } },
    });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    const isManager = actor.role === UserRole.MANAGER;
    // A Manager can only move leads held by them or their team — anything
    // else (another team's lead, or an unassigned one) is the Admin's.
    if (isManager && lead.assignedToId !== actor.userId && lead.assignedTo?.managerId !== actor.userId) {
      throw new NotFoundException('Lead not found');
    }

    const target = await this.prisma.user.findFirst({
      where: { id: assignedToId, organizationId: actor.organizationId, isActive: true },
    });
    if (!target) {
      throw new BadRequestException('assignedToId does not reference an active user in your organization');
    }

    // ...and can hand it to themselves, their own team, or another Manager —
    // never straight into someone else's team.
    if (
      isManager &&
      target.id !== actor.userId &&
      target.managerId !== actor.userId &&
      target.role !== UserRole.MANAGER
    ) {
      throw new ForbiddenException('Managers can only assign a lead to themselves, their own team, or another Manager');
    }

    // Hot leads from platforms are followed up by Managers, not presales.
    if (lead.intakeChannel === LeadIntakeChannel.PLATFORM && target.role !== UserRole.MANAGER) {
      throw new BadRequestException('This is a hot lead from a platform — it can only be assigned to a Manager');
    }

    const wasAssigned = Boolean(lead.assignedToId);
    // A hand-picked reassignment revives a NEW or LOST lead into the new
    // owner's active pipeline; any other status (e.g. IN_PROGRESS, CONVERTED)
    // is left as-is.
    const revivesStatus = ([LeadStatus.NEW, LeadStatus.LOST] as LeadStatus[]).includes(lead.status);

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        assignedToId,
        assignedAt: new Date(),
        status: revivesStatus ? LeadStatus.ASSIGNED : lead.status,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: wasAssigned ? LeadActivityType.REASSIGNED : LeadActivityType.ASSIGNED,
        description: lead.assignedTo
          ? `Lead reassigned from ${lead.assignedTo.firstName} ${lead.assignedTo.lastName} to ${target.firstName} ${target.lastName} by ${actor.email}`
          : `Lead assigned to ${target.firstName} ${target.lastName} by ${actor.email}`,
        performedById: actor.userId,
        metadata: { previousAssigneeId: lead.assignedToId, newAssigneeId: assignedToId },
      },
    });

    await this.leadNotifications.notifyAssigned(updated, {
      how: `assigned by ${actor.email}`,
      actorId: actor.userId,
      reassigned: wasAssigned,
    });

    return updated;
  }

  async findAll(actor: AuthenticatedUser, status?: LeadStatus) {
    return this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(status ? { status } : {}),
        ...leadVisibilityWhere(actor),
      },
      include: {
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
        project: { select: { id: true, name: true } },
        importBatch: IMPORT_BATCH_SUMMARY,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * How many leads have come in since the caller last opened the Leads list
   * — drives the "new" dot on the Leads nav item. Admins count every new
   * lead in the org; everyone else counts leads newly allocated into what
   * `findAll` shows them (their own, plus their team's for a Manager),
   * including reassignments.
   */
  async countUnseen(actor: AuthenticatedUser): Promise<number> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { leadsSeenAt: true },
    });
    if (!user) return 0;

    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);

    return this.prisma.lead.count({
      where: {
        organizationId: actor.organizationId,
        ...(isPrivileged
          ? { createdAt: { gt: user.leadsSeenAt } }
          : { AND: [leadVisibilityWhere(actor), { assignedAt: { gt: user.leadsSeenAt } }] }),
      },
    });
  }

  async markSeen(actor: AuthenticatedUser): Promise<void> {
    await this.prisma.user.updateMany({ where: { id: actor.userId }, data: { leadsSeenAt: new Date() } });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    const lead = await this.prisma.lead.findFirst({
      where: {
        id,
        organizationId: actor.organizationId,
        // A Manager can't open another team's (or an unassigned) lead.
        ...(actor.role === UserRole.MANAGER ? managerLeadScope(actor.userId) : {}),
      },
      include: {
        activityLogs: { orderBy: { createdAt: 'desc' } },
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
        project: { select: { id: true, name: true } },
        importBatch: IMPORT_BATCH_SUMMARY,
        // Lets the detail page show the WhatsApp chat for any lead that has
        // one — not only WHATSAPP-sourced leads, since a portal lead who
        // later messages on WhatsApp is matched onto their existing lead.
        _count: { select: { whatsappMessages: true } },
      },
    });

    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    return { ...lead, activityLogs: await this.withUserNames(actor.organizationId, lead.activityLogs) };
  }

  /**
   * The lead, if the actor may edit or delete its record: Admins/Super
   * Admins any lead in the org; a Manager only leads that were added by
   * hand or from an Excel sheet (portal/WhatsApp leads stay the Admin's)
   * and that sit in their own team. Everyone else, never.
   */
  private async findManageableLead(actor: AuthenticatedUser, leadId: string, action: 'edit' | 'delete') {
    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    if (!isPrivileged && actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException(`Only Managers, Admins, or Super Admins can ${action} leads`);
    }

    const lead = await this.prisma.lead.findFirst({
      where: {
        id: leadId,
        organizationId: actor.organizationId,
        ...(isPrivileged ? {} : managerLeadScope(actor.userId)),
      },
      include: {
        assignedTo: { select: { firstName: true, lastName: true, managerId: true } },
        project: { select: { id: true, name: true } },
      },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    if (!isPrivileged && !isManuallyAddedLead(lead)) {
      throw new ForbiddenException(
        `Managers can only ${action} leads that were added manually or uploaded from Excel — ask an Admin to ${action} this one`,
      );
    }

    return lead;
  }

  private async actorSummary(actor: AuthenticatedUser): Promise<LeadChangeActor> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { firstName: true, lastName: true },
    });
    return { id: actor.userId, role: actor.role, name: user ? `${user.firstName} ${user.lastName}` : actor.email };
  }

  /**
   * Edits a lead's own details — name, numbers, email, project, interest,
   * budget, referral. Admins can edit any lead; Managers the manually added
   * and Excel-uploaded leads in their team (see findManageableLead). The
   * change is logged on the lead's timeline and the Admins are notified
   * with exactly what changed.
   */
  async updateDetails(actor: AuthenticatedUser, leadId: string, dto: UpdateLeadDetailsDto) {
    const lead = await this.findManageableLead(actor, leadId, 'edit');

    let project: { id: string; name: string } | null | undefined;
    if (dto.projectId !== undefined) {
      project = dto.projectId
        ? await this.prisma.project.findFirst({
            where: { id: dto.projectId, organizationId: actor.organizationId },
            select: { id: true, name: true },
          })
        : null;
      if (dto.projectId && !project) {
        throw new BadRequestException('projectId does not reference a project in your organization');
      }
    }

    const budgetMin = dto.budgetMin !== undefined ? dto.budgetMin : lead.budgetMin?.toNumber() ?? null;
    const budgetMax = dto.budgetMax !== undefined ? dto.budgetMax : lead.budgetMax?.toNumber() ?? null;
    if (budgetMin != null && budgetMax != null && budgetMin > budgetMax) {
      throw new BadRequestException('budgetMin cannot be more than budgetMax');
    }

    const phone = dto.phone ?? lead.phone;
    const alternates = dto.alternatePhones ?? lead.alternatePhones;
    const phonesChanged = dto.phone !== undefined || dto.alternatePhones !== undefined;
    if (phonesChanged) {
      const owner = await this.dedupService.findExistingByPhone(actor.organizationId, [phone, ...alternates], lead.id);
      if (owner) {
        throw new ConflictException(
          `That number already belongs to another lead: ${owner.fullName} (${formatLeadNumber(owner.leadNumber)})`,
        );
      }
    }

    const data: Prisma.LeadUpdateInput = {
      fullName: dto.fullName?.trim(),
      ...(phonesChanged
        ? { phone, phoneNormalized: normalizePhone(phone), ...alternatePhoneFields(phone, alternates) }
        : {}),
      email: dto.email,
      ...(dto.projectId !== undefined
        ? { project: dto.projectId ? { connect: { id: dto.projectId } } : { disconnect: true } }
        : {}),
      propertyInterest: dto.propertyInterest,
      unitType: dto.unitType,
      city: dto.city,
      budgetMin: dto.budgetMin,
      budgetMax: dto.budgetMax,
      referredByName: dto.referredByName,
      referredByEmail: dto.referredByEmail,
      referredByPhone: dto.referredByPhone,
    };

    const show = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));
    const showList = (v: readonly string[]) => (v.length ? v.join(', ') : '—');
    const changes: LeadFieldChange[] = [];
    const track = (label: string, from: unknown, to: unknown) => {
      if (to !== undefined && show(from) !== show(to)) changes.push({ label, from: show(from), to: show(to) });
    };
    track('Name', lead.fullName, dto.fullName?.trim());
    track('Phone', lead.phone, dto.phone);
    if (dto.alternatePhones !== undefined) {
      const next = alternatePhoneFields(phone, alternates).alternatePhones;
      if (showList(lead.alternatePhones) !== showList(next)) {
        changes.push({ label: 'Other numbers', from: showList(lead.alternatePhones), to: showList(next) });
      }
    }
    track('Email', lead.email, dto.email);
    if (project !== undefined) track('Project', lead.project?.name, project?.name ?? null);
    track('Property interest', lead.propertyInterest, dto.propertyInterest);
    track('Unit type', lead.unitType, dto.unitType);
    track('City', lead.city, dto.city);
    track('Budget min', lead.budgetMin?.toNumber(), dto.budgetMin);
    track('Budget max', lead.budgetMax?.toNumber(), dto.budgetMax);
    track('Referred by', lead.referredByName, dto.referredByName);
    track('Referrer email', lead.referredByEmail, dto.referredByEmail);
    track('Referrer phone', lead.referredByPhone, dto.referredByPhone);

    if (changes.length === 0) {
      return this.findOne(actor, lead.id);
    }

    const updated = await this.prisma.lead.update({ where: { id: lead.id }, data });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.DETAILS_UPDATED,
        description: `Details edited by ${actor.email} — ${changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join('; ')}`,
        performedById: actor.userId,
        metadata: { changes: changes.map((c) => ({ ...c })) },
      },
    });

    await this.leadNotifications.notifyDetailsUpdated(
      { ...updated, assignedTo: lead.assignedTo },
      await this.actorSummary(actor),
      changes,
    );

    return this.findOne(actor, lead.id);
  }

  /**
   * Permanently deletes a lead. Admins/Super Admins can delete any lead,
   * whatever its status and whoever it's assigned to; Managers the manually
   * added and Excel-uploaded leads in their team (see findManageableLead).
   * Its activity log and check-out report entries cascade with it and its
   * WhatsApp chat is deleted alongside it; tasks and employee activities that
   * pointed at it are kept, just unlinked (their leadId is SET NULL by the
   * foreign key). The Admins are notified with a snapshot of what was removed.
   */
  async remove(actor: AuthenticatedUser, leadId: string): Promise<{ message: string; id: string }> {
    const lead = await this.findManageableLead(actor, leadId, 'delete');

    // whatsapp_messages.leadId is ON DELETE RESTRICT, so the chat has to go
    // first or the lead delete fails on the foreign key.
    await this.prisma.$transaction([
      this.prisma.whatsAppMessage.deleteMany({ where: { leadId } }),
      this.prisma.lead.delete({ where: { id: leadId } }),
    ]);

    // The lead's own activity log is deleted with it, so this log line and
    // the notifications below are the remaining record of who removed it.
    this.logger.log(
      `Lead ${lead.id} (#${lead.leadNumber} ${lead.fullName}, ${lead.phone}, status ${lead.status}, ` +
        `assigned to ${lead.assignedToId ?? 'nobody'}) permanently deleted by ${actor.email}`,
    );

    await this.leadNotifications.notifyDeleted(
      {
        organizationId: lead.organizationId,
        leadNumber: lead.leadNumber,
        fullName: lead.fullName,
        phone: lead.phone,
        email: lead.email,
        source: formatSourceLabel(lead.source),
        status: lead.status,
        projectName: lead.project?.name ?? null,
        assignedToId: lead.assignedToId,
        assigneeName: lead.assignedTo ? `${lead.assignedTo.firstName} ${lead.assignedTo.lastName}` : null,
        assigneeManagerId: lead.assignedTo?.managerId ?? null,
      },
      await this.actorSummary(actor),
    );

    return { message: 'Lead deleted', id: lead.id };
  }

  /**
   * Older timeline entries were saved as "assigned to user <uuid>". Swaps
   * any user id in a description for that person's name at read time, so
   * history reads naturally without rewriting stored rows. Ids that no
   * longer match a user in the org are left as they are.
   */
  private async withUserNames<T extends { description: string }>(organizationId: string, logs: T[]): Promise<T[]> {
    const userIdInText = /(?:user )?\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

    const ids = new Set<string>();
    for (const log of logs) {
      for (const match of log.description.matchAll(userIdInText)) ids.add(match[1]);
    }
    if (ids.size === 0) return logs;

    const users = await this.prisma.user.findMany({
      where: { id: { in: [...ids] }, organizationId },
      select: { id: true, firstName: true, lastName: true },
    });
    const names = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));

    return logs.map((log) => ({
      ...log,
      description: log.description.replace(userIdInText, (match, id: string) => names.get(id) ?? match),
    }));
  }

  async updateStatus(actor: AuthenticatedUser, leadId: string, dto: UpdateLeadStatusDto): Promise<Lead> {
    const { status: newStatus, progressStage, progressStageNote } = dto;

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
      throw new ForbiddenException("You do not have permission to change this lead's status");
    }

    const isSameStatus = lead.status === newStatus;
    if (isSameStatus && newStatus !== LeadStatus.IN_PROGRESS) {
      throw new BadRequestException('Lead is already in this status');
    }

    if (newStatus === LeadStatus.IN_PROGRESS && !progressStage) {
      throw new BadRequestException('progressStage is required when moving a lead to IN_PROGRESS');
    }

    const previousStatus = lead.status;

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        status: newStatus,
        progressStage: newStatus === LeadStatus.IN_PROGRESS ? progressStage : null,
        progressStageNote: newStatus === LeadStatus.IN_PROGRESS ? progressStageNote ?? null : null,
        // Monthly conversion targets count a sale in the month it closed.
        ...(isSameStatus ? {} : { convertedAt: newStatus === LeadStatus.CONVERTED ? new Date() : null }),
      },
    });

    const stageNote =
      newStatus === LeadStatus.IN_PROGRESS
        ? ` (stage: ${progressStage === LeadProgressStage.OTHER ? progressStageNote : progressStage})`
        : '';

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.STATUS_UPDATED,
        description: isSameStatus
          ? `Progress stage updated${stageNote} by ${actor.email}`
          : `Status changed from ${previousStatus} to ${newStatus}${stageNote} by ${actor.email}`,
        performedById: actor.userId,
        metadata: { previousStatus, newStatus, progressStage: progressStage ?? null, progressStageNote: progressStageNote ?? null },
      },
    });

    if (!isSameStatus && newStatus === LeadStatus.LOST && lead.assignedToId) {
      const organization = await this.prisma.organization.findUnique({
        where: { id: actor.organizationId },
        select: { autoReallocateLostLeads: true },
      });
      if (organization?.autoReallocateLostLeads) {
        const reallocated = await this.reallocateLostLead(updated, lead.assignedToId, `auto-shuffle (org setting)`);
        if (reallocated) {
          return reallocated;
        }
      }
    }

    return updated;
  }

  /**
   * Updates follow-up tracking fields (last contact, next follow-up, site
   * visit, booking probability/value, objections, etc). Same access rule as
   * `updateStatus`: the lead's assignee, their Manager, or an Admin/Super
   * Admin.
   */
  async updateFollowUp(actor: AuthenticatedUser, leadId: string, dto: UpdateLeadFollowUpDto): Promise<Lead> {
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
      throw new ForbiddenException("You do not have permission to update this lead's follow-up details");
    }

    if (dto.alternatePhones?.length) {
      const owner = await this.dedupService.findExistingByPhone(actor.organizationId, dto.alternatePhones);
      if (owner && owner.id !== lead.id) {
        throw new BadRequestException(`That number already belongs to another lead: ${owner.fullName} (${formatLeadNumber(owner.leadNumber)})`);
      }
    }

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        ...(dto.alternatePhones !== undefined ? alternatePhoneFields(lead.phone, dto.alternatePhones) : {}),
        lastContactedAt: dto.lastContactedAt !== undefined ? new Date(dto.lastContactedAt) : undefined,
        nextFollowUpAt: dto.nextFollowUpAt !== undefined ? new Date(dto.nextFollowUpAt) : undefined,
        siteVisitDate: dto.siteVisitDate !== undefined ? new Date(dto.siteVisitDate) : undefined,
        visitStatus: dto.visitStatus,
        leadTemperature: dto.leadTemperature,
        purpose: dto.purpose,
        plotSizeSqFt: dto.plotSizeSqFt,
        mainObjection: dto.mainObjection,
        bookingProbability: dto.bookingProbability,
        bookingStatus: dto.bookingStatus,
        bookingValue: dto.bookingValue,
        lostNurtureReason: dto.lostNurtureReason,
        remarks: dto.remarks,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.NOTE_ADDED,
        description: `Follow-up details updated by ${actor.email}`,
        performedById: actor.userId,
        metadata: { ...dto },
      },
    });

    return updated;
  }

  /**
   * One row per sales executive: lead volume, visit/booking activity, and
   * conversion rates, computed from the Lead follow-up/sheet fields.
   * Managers see only their own direct reports; Admins/Super Admins see the
   * whole organization.
   */
  async getTeamPerformance(actor: AuthenticatedUser) {
    if (!([UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Managers, Admins, or Super Admins can view team performance');
    }

    const executives = await this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        role: { in: [UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT] },
        ...(actor.role === UserRole.MANAGER ? { managerId: actor.userId } : {}),
      },
      select: { id: true, firstName: true, lastName: true, role: true },
      orderBy: { firstName: 'asc' },
    });

    if (executives.length === 0) {
      return [];
    }

    const leads = await this.prisma.lead.findMany({
      where: { organizationId: actor.organizationId, assignedToId: { in: executives.map((e) => e.id) } },
      select: {
        assignedToId: true,
        status: true,
        leadTemperature: true,
        visitStatus: true,
        bookingStatus: true,
        bookingValue: true,
        nextFollowUpAt: true,
      },
    });

    const byExecutive = new Map<string, typeof leads>();
    for (const lead of leads) {
      const list = byExecutive.get(lead.assignedToId!) ?? [];
      list.push(lead);
      byExecutive.set(lead.assignedToId!, list);
    }

    const now = new Date();
    const openStatuses: LeadStatus[] = [LeadStatus.NEW, LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS];
    const round1 = (n: number) => Math.round(n * 10) / 10;

    return executives.map((exec) => {
      const list = byExecutive.get(exec.id) ?? [];
      const totalLeads = list.length;
      const hotLeads = list.filter((l) => l.leadTemperature === 'HOT').length;
      const visitsPlanned = list.filter((l) => l.visitStatus && l.visitStatus !== 'NOT_SCHEDULED').length;
      const visitsDone = list.filter((l) => l.visitStatus === 'DONE').length;
      const bookedLeads = list.filter((l) => l.bookingStatus === 'BOOKED');
      const bookings = bookedLeads.length;
      const bookingValue = bookedLeads.reduce((sum, l) => sum + Number(l.bookingValue ?? 0), 0);
      const overdueFollowUps = list.filter(
        (l) => l.nextFollowUpAt && l.nextFollowUpAt.getTime() < now.getTime() && openStatuses.includes(l.status),
      ).length;

      return {
        userId: exec.id,
        fullName: `${exec.firstName} ${exec.lastName}`,
        role: exec.role,
        totalLeads,
        hotLeads,
        visitsPlanned,
        visitsDone,
        bookings,
        bookingValue,
        overdueFollowUps,
        visitConversionPct: visitsPlanned > 0 ? round1((visitsDone / visitsPlanned) * 100) : 0,
        leadToBookingPct: totalLeads > 0 ? round1((bookings / totalLeads) * 100) : 0,
      };
    });
  }

  /**
   * Bulk "shuffle" action for Manual mode: reassigns the given lost leads (or
   * every currently-lost lead in scope, if `leadIds` is omitted) to a
   * different eligible team member each — never back to whoever lost it.
   * A Manager's shuffle stays inside their own team: only their direct
   * reports' lost leads, handed only to another of their direct reports.
   * Admins/Super Admins can shuffle any lost lead across the whole org.
   */
  async shuffleLostLeads(actor: AuthenticatedUser, leadIds?: string[]) {
    if (!([UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Managers, Admins, or Super Admins can shuffle lost leads');
    }
    const teamManagerId = actor.role === UserRole.MANAGER ? actor.userId : null;

    const lostLeads = await this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        status: LeadStatus.LOST,
        ...(leadIds ? { id: { in: leadIds } } : {}),
        ...(teamManagerId ? { assignedTo: { managerId: teamManagerId } } : {}),
      },
      include: { assignedTo: { select: { id: true } } },
    });

    const results: { leadId: string; reassignedToId: string | null }[] = [];
    for (const lead of lostLeads) {
      if (!lead.assignedToId) continue;
      const reallocated = await this.reallocateLostLead(
        lead,
        lead.assignedToId,
        `manual shuffle by ${actor.email}`,
        teamManagerId,
      );
      results.push({ leadId: lead.id, reassignedToId: reallocated?.assignedToId ?? null });
    }

    return {
      attempted: lostLeads.length,
      reassigned: results.filter((r) => r.reassignedToId).length,
      results,
    };
  }

  /**
   * Hands a lost lead to a different eligible team member (excluding
   * whoever just lost it) and flips it back to ASSIGNED so it re-enters the
   * new owner's active pipeline. Returns null (leaving the lead LOST) if no
   * one else is eligible right now. `teamManagerId` keeps the lead inside
   * that Manager's team.
   */
  private async reallocateLostLead(
    lead: Lead,
    excludeUserId: string,
    reason: string,
    teamManagerId: string | null = null,
  ): Promise<Lead | null> {
    const newAssigneeId = await this.allocationService.selectReassignee(
      lead.organizationId,
      excludeUserId,
      lead.projectId,
      allocationPoolFor(lead.intakeChannel),
      teamManagerId,
    );
    if (!newAssigneeId) {
      return null;
    }

    const updated = await this.prisma.lead.update({
      where: { id: lead.id },
      data: { assignedToId: newAssigneeId, assignedAt: new Date(), status: LeadStatus.ASSIGNED },
      include: { assignedTo: { select: { firstName: true, lastName: true } } },
    });
    const newAssigneeName = updated.assignedTo
      ? `${updated.assignedTo.firstName} ${updated.assignedTo.lastName}`
      : 'a different team member';

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.REASSIGNED,
        description: `Lost lead reassigned to ${newAssigneeName} (${reason})`,
        metadata: { previousAssigneeId: excludeUserId, newAssigneeId, reason },
      },
    });

    await this.leadNotifications.notifyAssigned(updated, {
      how: `a lost lead handed to you for a fresh attempt (${reason})`,
      reassigned: true,
    });

    return updated;
  }
}
