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
  LeadAllocationPool,
  LeadIntakeChannel,
  LeadProgressStage,
  LeadSource,
  LeadStatus,
  LeadTemperature,
  Prisma,
  TaskType,
  UserRole,
  VisitStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { formatBusinessDateTime } from '../../../common/utils/business-date.util';
import {
  extraProjectTeamWhere,
  handedOverByWhere,
  hasFullLeadAccess,
  leadReadableWhere,
  leadVisibilityWhere,
  managerLeadScope,
} from '../../../common/utils/lead-scope.util';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { UpdateLeadStatusDto } from '../dto/update-lead-status.dto';
import { UpdateLeadFollowUpDto } from '../dto/update-lead-followup.dto';
import { UpdateLeadDetailsDto } from '../dto/update-lead-details.dto';
import { allocationPoolFor, LeadAllocationService, projectTeamActionNeeded } from './lead-allocation.service';
import { LeadProjectMatcherService } from './lead-project-matcher.service';
import { alternatePhoneFields, formatLeadNumber, formatSourceLabel, LeadDedupService, normalizePhone } from './lead-dedup.service';
import { LeadChangeActor, LeadFieldChange, LeadNotificationsService } from './lead-notifications.service';
import { LeadAutoTasksService } from './lead-auto-tasks.service';

/**
 * Leads someone keyed in by hand or brought in from an Excel sheet — the
 * ones a Manager may edit and delete. Leads from before intake channels were
 * tracked count when their source is MANUAL.
 */
export function isManuallyAddedLead(lead: Pick<Lead, 'intakeChannel' | 'source'>): boolean {
  if (lead.intakeChannel === null) return lead.source === LeadSource.MANUAL;
  return lead.intakeChannel === LeadIntakeChannel.MANUAL || lead.intakeChannel === LeadIntakeChannel.BULK_UPLOAD;
}

/**
 * Who may move a lead through its statuses (and record its site visits):
 * the person it's assigned to, their Manager, or an Admin/Super Admin.
 */
export function canChangeLeadStatus(
  actor: AuthenticatedUser,
  lead: Pick<Lead, 'assignedToId'> & { assignedTo: { managerId: string | null } | null },
): boolean {
  return (
    lead.assignedToId === actor.userId ||
    (actor.role === UserRole.MANAGER && lead.assignedTo?.managerId === actor.userId) ||
    ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role)
  );
}

/** `isManuallyAddedLead` as a query filter. */
const MANUALLY_ADDED_LEADS: Prisma.LeadWhereInput = {
  OR: [
    { intakeChannel: { in: [LeadIntakeChannel.MANUAL, LeadIntakeChannel.BULK_UPLOAD] } },
    { intakeChannel: null, source: LeadSource.MANUAL },
  ],
};

// A hand-picked reassignment revives a NEW or LOST lead into the new owner's
// active pipeline; any other status (e.g. IN_PROGRESS, CONVERTED) is left as-is.
const REVIVED_ON_ASSIGN: LeadStatus[] = [LeadStatus.NEW, LeadStatus.LOST];

// Bulk actions write in chunks so a whole sheet's worth of ids stays well
// under Postgres's bind-parameter limit, inside one transaction.
const BULK_CHUNK_SIZE = 1000;
const BULK_TX_TIMEOUT_MS = 120_000;

function chunked<T>(items: T[], size = BULK_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * Which pool a lost lead is reshuffled within. A hot or WhatsApp lead
 * normally moves between Managers, but one a Manager handed to their team
 * (or a WhatsApp lead from when those went straight to presales) is presales
 * work by then, so it's reshuffled among presales instead.
 */
function reallocationPool(channel: LeadIntakeChannel | null, holderRole: UserRole | null | undefined): LeadAllocationPool {
  const pool = allocationPoolFor(channel);
  if (pool === LeadAllocationPool.MANAGER && holderRole && holderRole !== UserRole.MANAGER) {
    return LeadAllocationPool.PRESALES;
  }
  return pool;
}

type AssignTarget = { id: string; firstName: string; lastName: string; role: UserRole; managerId: string | null };
type AssignableLead = Pick<Lead, 'id' | 'assignedToId'> & {
  assignedTo: { firstName: string; lastName: string } | null;
};

// Who provided an Excel-uploaded lead — shown on the lead list and detail page.
const IMPORT_BATCH_SUMMARY = {
  select: {
    id: true,
    fileName: true,
    createdAt: true,
    uploadedBy: { select: { id: true, firstName: true, lastName: true, role: true } },
  },
} satisfies Prisma.LeadImportBatchDefaultArgs;

// A project as shown with a lead: its location drives the location filter.
const PROJECT_SUMMARY = { select: { id: true, name: true, location: true } } satisfies Prisma.ProjectDefaultArgs;

// The extra projects a lead is also interested in, oldest first.
const INTERESTED_PROJECTS = {
  select: { project: PROJECT_SUMMARY },
  orderBy: { createdAt: 'asc' },
} satisfies Prisma.Lead$interestedProjectsArgs;

type ProjectSummary = { id: string; name: string; location: string | null };

/** Swaps the join rows for the projects themselves: `interestedProjects: [{ id, name, location }]`. */
function flattenInterestedProjects<T extends { interestedProjects: { project: ProjectSummary }[] }>(
  lead: T,
): Omit<T, 'interestedProjects'> & { interestedProjects: ProjectSummary[] } {
  return { ...lead, interestedProjects: lead.interestedProjects.map((i) => i.project) };
}

const sameTime = (a: Date | null | undefined, b: Date | null | undefined) =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
    private readonly dedupService: LeadDedupService,
    private readonly leadNotifications: LeadNotificationsService,
    private readonly projectMatcher: LeadProjectMatcherService,
    private readonly autoTasks: LeadAutoTasksService,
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
    const otherProjects = await this.resolveOtherProjects(actor.organizationId, dto.otherProjectIds ?? [], dto.projectId ?? null);

    let assignedToId: string | null = dto.assignedToId ?? null;
    const selfAssigned = assignedToId === actor.userId;

    // Anyone may keep a lead they add themselves; handing it to someone
    // else is for the roles that assign leads.
    if (assignedToId && !selfAssigned) {
      this.assertCanAssign(actor);
    }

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
        interestedProjects: { create: otherProjects.map((p) => ({ projectId: p.id })) },
      },
    });

    if (dto.assignedToId && !selfAssigned) {
      await this.recordHandovers([lead.id], actor.userId);
    }

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead manually created by ${actor.email}${selfAssigned ? ' and assigned to themselves' : assignedToId ? ' and auto/manually assigned' : ''}${dto.referredByName ? ` (referred by ${dto.referredByName})` : ''}`,
        performedById: actor.userId,
        metadata: { assignedToId, referredByName: dto.referredByName ?? null },
      },
    });

    await this.leadNotifications.notifyCaptured(lead, `manual entry by ${actor.email}`, actor.userId);
    await this.leadNotifications.notifyAssigned(lead, {
      how: selfAssigned
        ? `self-assigned by ${actor.email}`
        : dto.assignedToId
          ? `assigned by ${actor.email}`
          : `auto-assigned (added manually by ${actor.email})`,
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

    // Portal leads are hot leads, handled by a Manager — tagged and routed
    // by project the same way as LeadsWebhookService.ingest.
    const project = await this.projectMatcher.matchPlatformLead(organizationId, { propertyInterest: dto.propertyInterest });
    const allocation = await this.allocationService.allocateToManager(
      organizationId,
      project?.id ?? null,
      LeadIntakeChannel.PLATFORM,
    );
    const assignedToId = allocation.assigneeId;

    const lead = await this.prisma.lead.create({
      data: {
        organizationId,
        source: dto.source,
        sourceLeadId: dto.sourceLeadId,
        fullName: dto.fullName,
        phone: dto.phone,
        phoneNormalized: normalizePhone(dto.phone),
        email: dto.email,
        projectId: project?.id,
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
          project ? ` for project ${project.name}` : ''
        }${assignedToId ? ' and auto-assigned to a manager' : ''}`,
        metadata: {
          assignedToId,
          source: dto.source,
          projectId: project?.id ?? null,
          allocation: allocation.outcome,
          intakeChannel: LeadIntakeChannel.PLATFORM,
        },
      },
    });

    await this.leadNotifications.notifyCaptured(
      lead,
      formatSourceLabel(dto.source),
      null,
      project ? projectTeamActionNeeded(allocation, project.name) : null,
    );
    await this.leadNotifications.notifyAssigned(lead, {
      how: `a hot lead from ${formatSourceLabel(dto.source)} — follow it up yourself`,
    });

    return { lead, deduplicated: false };
  }

  async assign(actor: AuthenticatedUser, leadId: string, assignedToId: string): Promise<Lead> {
    this.assertCanAssign(actor);

    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: { assignedTo: { select: { firstName: true, lastName: true, managerId: true } } },
    });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    // A Manager can only move leads held by them or their team — anything
    // else (another team's lead, or an unassigned one) is the Admin's. That
    // includes taking back a lead auto-allocated to one of their team.
    if (actor.role === UserRole.MANAGER && lead.assignedToId !== actor.userId && lead.assignedTo?.managerId !== actor.userId) {
      throw new NotFoundException('Lead not found');
    }

    const target = await this.findAssignTarget(actor, assignedToId);

    const wasAssigned = Boolean(lead.assignedToId);
    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        assignedToId,
        assignedAt: new Date(),
        status: REVIVED_ON_ASSIGN.includes(lead.status) ? LeadStatus.ASSIGNED : lead.status,
      },
    });

    await this.prisma.leadActivityLog.create({ data: this.assignmentLog(actor, lead, target) });
    await this.afterHandover(actor, [leadId], target.id);

    await this.leadNotifications.notifyAssigned(updated, {
      how: `assigned by ${actor.email}`,
      actorId: actor.userId,
      reassigned: wasAssigned,
    });

    return updated;
  }

  /**
   * Hands every selected lead to one person — the same rules as `assign`,
   * checked lead by lead: leads the actor can't move (or that are already
   * with that person) are skipped and reported back rather than failing the
   * whole selection. The assignee gets one summary notification.
   */
  async assignMany(actor: AuthenticatedUser, leadIds: string[], assignedToId: string) {
    this.assertCanAssign(actor);
    const target = await this.findAssignTarget(actor, assignedToId);
    const ids = [...new Set(leadIds)];

    const leads = await this.prisma.lead.findMany({
      where: {
        id: { in: ids },
        organizationId: actor.organizationId,
        ...(actor.role === UserRole.MANAGER ? managerLeadScope(actor.userId) : {}),
      },
      include: { assignedTo: { select: { firstName: true, lastName: true } } },
    });

    const found = new Set(leads.map((l) => l.id));
    const skipped: { leadId: string; reason: string }[] = ids
      .filter((id) => !found.has(id))
      .map((leadId) => ({ leadId, reason: 'Lead not found' }));
    const toAssign: typeof leads = [];
    for (const lead of leads) {
      if (lead.assignedToId === target.id) {
        skipped.push({ leadId: lead.id, reason: `Already assigned to ${target.firstName} ${target.lastName}` });
      } else {
        toAssign.push(lead);
      }
    }

    if (toAssign.length > 0) {
      const now = new Date();
      const revived = toAssign.filter((l) => REVIVED_ON_ASSIGN.includes(l.status)).map((l) => l.id);
      const kept = toAssign.filter((l) => !REVIVED_ON_ASSIGN.includes(l.status)).map((l) => l.id);

      await this.prisma.$transaction(
        async (tx) => {
          for (const chunk of chunked(revived)) {
            await tx.lead.updateMany({
              where: { id: { in: chunk } },
              data: { assignedToId: target.id, assignedAt: now, status: LeadStatus.ASSIGNED },
            });
          }
          for (const chunk of chunked(kept)) {
            await tx.lead.updateMany({ where: { id: { in: chunk } }, data: { assignedToId: target.id, assignedAt: now } });
          }
          for (const chunk of chunked(toAssign)) {
            await tx.leadActivityLog.createMany({ data: chunk.map((lead) => this.assignmentLog(actor, lead, target)) });
          }
        },
        { timeout: BULK_TX_TIMEOUT_MS },
      );
      await this.afterHandover(
        actor,
        toAssign.map((l) => l.id),
        target.id,
      );

      await this.leadNotifications.notifyBulkAssigned({
        organizationId: actor.organizationId,
        assigneeId: target.id,
        count: toAssign.length,
        hotCount: toAssign.filter((l) => l.intakeChannel === LeadIntakeChannel.PLATFORM).length,
        how: `assigned by ${actor.email}`,
        actorId: actor.userId,
      });
    }

    return { attempted: ids.length, assigned: toAssign.length, skipped };
  }

  /**
   * After leads move to `assigneeId`: the one who moved them keeps view-only
   * access (unless they kept the leads themselves), and the leads' open
   * follow-up / site-visit To-Do tasks go to the new assignee.
   */
  private async afterHandover(actor: AuthenticatedUser, leadIds: string[], assigneeId: string): Promise<void> {
    if (assigneeId !== actor.userId) {
      await this.recordHandovers(leadIds, actor.userId);
    }
    await this.autoTasks.moveToAssignee(leadIds, assigneeId);
  }

  /** Notes that `userId` handed these leads over (see LeadHandover). */
  private async recordHandovers(leadIds: string[], userId: string): Promise<void> {
    const now = new Date();
    for (const chunk of chunked(leadIds)) {
      await this.prisma.leadHandover.createMany({
        data: chunk.map((leadId) => ({ leadId, userId, firstHandedAt: now, lastHandedAt: now })),
        skipDuplicates: true,
      });
      await this.prisma.leadHandover.updateMany({
        where: { userId, leadId: { in: chunk } },
        data: { lastHandedAt: now },
      });
    }
  }

  /**
   * The org's projects behind `ids`, without repeats or the lead's main
   * project (it's already the lead's project). Throws if any isn't the org's.
   */
  private async resolveOtherProjects(organizationId: string, ids: string[], mainProjectId: string | null) {
    const wanted = [...new Set(ids)].filter((id) => id !== mainProjectId);
    if (wanted.length === 0) return [];
    const projects = await this.prisma.project.findMany({
      where: { id: { in: wanted }, organizationId },
      select: { id: true, name: true },
    });
    if (projects.length !== wanted.length) {
      throw new BadRequestException('otherProjectIds must only reference projects in your organization');
    }
    return wanted.map((id) => projects.find((p) => p.id === id)!);
  }

  private assertCanAssign(actor: AuthenticatedUser): void {
    if (!([UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Managers, Admins, or Super Admins can assign leads');
    }
  }

  /**
   * Who a lead is being handed to: an active user in the org. Admins can
   * move any lead to anyone across the organization — hot platform leads
   * included (they only *start* with a Manager). A Manager can hand leads to
   * themselves, their own team, or another Manager — never straight into
   * someone else's team.
   */
  private async findAssignTarget(actor: AuthenticatedUser, assignedToId: string): Promise<AssignTarget> {
    const target = await this.prisma.user.findFirst({
      where: { id: assignedToId, organizationId: actor.organizationId, isActive: true },
      select: { id: true, firstName: true, lastName: true, role: true, managerId: true },
    });
    if (!target) {
      throw new BadRequestException('assignedToId does not reference an active user in your organization');
    }

    if (
      actor.role === UserRole.MANAGER &&
      target.id !== actor.userId &&
      target.managerId !== actor.userId &&
      target.role !== UserRole.MANAGER
    ) {
      throw new ForbiddenException('Managers can only assign a lead to themselves, their own team, or another Manager');
    }
    return target;
  }

  private assignmentLog(
    actor: AuthenticatedUser,
    lead: AssignableLead,
    target: AssignTarget,
  ): Prisma.LeadActivityLogCreateManyInput {
    return {
      leadId: lead.id,
      type: lead.assignedToId ? LeadActivityType.REASSIGNED : LeadActivityType.ASSIGNED,
      description: lead.assignedTo
        ? `Lead reassigned from ${lead.assignedTo.firstName} ${lead.assignedTo.lastName} to ${target.firstName} ${target.lastName} by ${actor.email}`
        : `Lead assigned to ${target.firstName} ${target.lastName} by ${actor.email}`,
      performedById: actor.userId,
      metadata: { previousAssigneeId: lead.assignedToId, newAssigneeId: target.id },
    };
  }

  /**
   * The leads the actor works on. With `includeShared`, also (marked
   * `viewOnly`) the leads that list a project the actor is on the team of as
   * an extra project of interest.
   */
  async findAll(actor: AuthenticatedUser, status?: LeadStatus, includeShared = false) {
    const own = leadVisibilityWhere(actor);
    const scope =
      includeShared && Object.keys(own).length > 0 ? { OR: [own, extraProjectTeamWhere(actor.userId)] } : own;

    const leads = await this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(status ? { status } : {}),
        ...scope,
      },
      include: {
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
        project: PROJECT_SUMMARY,
        interestedProjects: INTERESTED_PROJECTS,
        importBatch: IMPORT_BATCH_SUMMARY,
      },
      orderBy: { createdAt: 'desc' },
    });
    return leads.map((lead) => ({ ...flattenInterestedProjects(lead), viewOnly: !hasFullLeadAccess(actor, lead) }));
  }

  /**
   * "Assigned by me": leads the actor handed to someone else and that are
   * now with another person (or nobody), newest handover first — with who
   * has them, where they stand and the latest thing that happened on them.
   */
  async findHandedOver(actor: AuthenticatedUser) {
    const leads = await this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        ...handedOverByWhere(actor.userId),
        OR: [{ assignedToId: null }, { assignedToId: { not: actor.userId } }],
      },
      include: {
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
        project: PROJECT_SUMMARY,
        interestedProjects: INTERESTED_PROJECTS,
        handovers: { where: { userId: actor.userId }, select: { firstHandedAt: true, lastHandedAt: true } },
        activityLogs: { orderBy: { createdAt: 'desc' }, take: 1, select: { type: true, description: true, createdAt: true } },
      },
    });

    return leads
      .map(({ handovers, activityLogs, ...lead }) => ({
        ...flattenInterestedProjects(lead),
        viewOnly: !hasFullLeadAccess(actor, lead),
        handedOverAt: handovers[0]?.lastHandedAt ?? null,
        lastActivity: activityLogs[0] ?? null,
      }))
      .sort((a, b) => (b.handedOverAt?.getTime() ?? 0) - (a.handedOverAt?.getTime() ?? 0));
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
        // The list's scope — a Manager can't open another team's (or an
        // unassigned) lead, an individual contributor only their own — plus,
        // view-only, leads they handed over and leads interested in a project
        // they're on the team of.
        ...leadReadableWhere(actor),
      },
      include: {
        // Who made each change, for history such as the lead's past remarks.
        activityLogs: {
          orderBy: { createdAt: 'desc' },
          include: { performedBy: { select: { firstName: true, lastName: true } } },
        },
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
        project: PROJECT_SUMMARY,
        interestedProjects: INTERESTED_PROJECTS,
        importBatch: IMPORT_BATCH_SUMMARY,
        // The Click-to-WhatsApp ad the lead came from, if any.
        adSource: { select: { id: true, adId: true, headline: true, sourceUrl: true, projectId: true } },
        // Lets the detail page show the WhatsApp chat for any lead that has
        // one — not only WHATSAPP-sourced leads, since a portal lead who
        // later messages on WhatsApp is matched onto their existing lead.
        _count: { select: { whatsappMessages: true } },
      },
    });

    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    return {
      ...flattenInterestedProjects(lead),
      // Opened only to track it: no edits, stage changes or follow-ups.
      viewOnly: !hasFullLeadAccess(actor, lead),
      activityLogs: await this.withUserNames(actor.organizationId, lead.activityLogs),
    };
  }

  /**
   * The lead, if the actor may edit or delete its record: Admins/Super
   * Admins any lead in the org; a Manager only leads that were added by
   * hand or from an Excel sheet (portal/WhatsApp leads stay the Admin's)
   * and that sit in their own team. Whoever a lead is assigned to may also
   * edit it, whatever its source — but not delete it.
   */
  private async findManageableLead(actor: AuthenticatedUser, leadId: string, action: 'edit' | 'delete') {
    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);

    const lead = await this.prisma.lead.findFirst({
      where: {
        id: leadId,
        organizationId: actor.organizationId,
        ...leadVisibilityWhere(actor),
      },
      include: {
        assignedTo: { select: { firstName: true, lastName: true, managerId: true } },
        project: { select: { id: true, name: true } },
        interestedProjects: INTERESTED_PROJECTS,
      },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    if (isPrivileged || (action === 'edit' && lead.assignedToId === actor.userId)) {
      return lead;
    }

    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException(`Only Managers, Admins, or Super Admins can ${action} leads`);
    }
    if (!isManuallyAddedLead(lead)) {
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
   * and Excel-uploaded leads in their team; the assignee their own lead (see
   * findManageableLead). The change is logged on the lead's timeline and the Admins are notified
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

    // The extra projects, never repeating the main one: a project made the
    // main project drops out of the extras.
    const mainProjectId = dto.projectId !== undefined ? dto.projectId : lead.projectId;
    const currentOthers = lead.interestedProjects.map((i) => i.project);
    const nextOthers =
      dto.otherProjectIds !== undefined
        ? await this.resolveOtherProjects(actor.organizationId, dto.otherProjectIds, mainProjectId)
        : currentOthers.filter((p) => p.id !== mainProjectId);
    const othersChanged =
      nextOthers.length !== currentOthers.length || nextOthers.some((p) => !currentOthers.some((c) => c.id === p.id));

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
      ...(othersChanged
        ? { interestedProjects: { deleteMany: {}, create: nextOthers.map((p) => ({ projectId: p.id })) } }
        : {}),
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
    if (othersChanged) {
      changes.push({
        label: 'Also interested in',
        from: showList(currentOthers.map((p) => p.name)),
        to: showList(nextOthers.map((p) => p.name)),
      });
    }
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
   * Permanently deletes every selected lead the actor may delete (same rule
   * as `remove`: Admins any lead, Managers the manually added and
   * Excel-uploaded leads in their team). Any others are skipped, not failed.
   */
  async removeMany(actor: AuthenticatedUser, leadIds: string[]) {
    const ids = [...new Set(leadIds)];
    const deletedIds = await this.deleteLeads(actor, { id: { in: ids } }, null);
    return { attempted: ids.length, deleted: deletedIds.length, skipped: ids.length - deletedIds.length, deletedIds };
  }

  /**
   * Deletes, in one go, every lead that came from one uploaded Excel sheet —
   * for a Manager, the ones in their own team. The upload itself stays in
   * the Admin's upload history (with its original file).
   */
  async removeImportBatchLeads(actor: AuthenticatedUser, batchId: string) {
    this.manageableLeadsWhere(actor, 'delete');
    const batch = await this.prisma.leadImportBatch.findFirst({
      where: { id: batchId, organizationId: actor.organizationId },
      select: { id: true, fileName: true },
    });
    if (!batch) {
      throw new NotFoundException('Upload not found');
    }

    const deletedIds = await this.deleteLeads(actor, { importBatchId: batch.id }, `from the sheet ${batch.fileName}`);
    // Left over: other teams' leads, when a Manager cleared their own share.
    const remaining = await this.prisma.lead.count({ where: { importBatchId: batch.id } });
    return { batchId: batch.id, fileName: batch.fileName, deleted: deletedIds.length, remaining, deletedIds };
  }

  /** `findManageableLead`'s rule as a query filter (after the same role check). */
  private manageableLeadsWhere(actor: AuthenticatedUser, action: 'edit' | 'delete'): Prisma.LeadWhereInput {
    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    if (!isPrivileged && actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException(`Only Managers, Admins, or Super Admins can ${action} leads`);
    }
    return isPrivileged ? {} : { AND: [managerLeadScope(actor.userId), MANUALLY_ADDED_LEADS] };
  }

  /**
   * Deletes the org's leads matching `where` that the actor may delete, the
   * same way `remove` deletes one (WhatsApp chat first, then the lead), all
   * in one transaction. Sends one summary notification instead of one per
   * lead. Returns the ids actually deleted.
   */
  private async deleteLeads(actor: AuthenticatedUser, where: Prisma.LeadWhereInput, context: string | null): Promise<string[]> {
    const leads = await this.prisma.lead.findMany({
      where: { AND: [where, { organizationId: actor.organizationId }, this.manageableLeadsWhere(actor, 'delete')] },
      select: { id: true, leadNumber: true, fullName: true, assignedToId: true, assignedTo: { select: { managerId: true } } },
      orderBy: { leadNumber: 'asc' },
    });
    if (leads.length === 0) return [];

    const ids = leads.map((l) => l.id);
    await this.prisma.$transaction(
      async (tx) => {
        for (const chunk of chunked(ids)) {
          // whatsapp_messages.leadId is ON DELETE RESTRICT — see `remove`.
          await tx.whatsAppMessage.deleteMany({ where: { leadId: { in: chunk } } });
          await tx.lead.deleteMany({ where: { id: { in: chunk }, organizationId: actor.organizationId } });
        }
      },
      { timeout: BULK_TX_TIMEOUT_MS },
    );

    this.logger.log(
      `${leads.length} lead(s)${context ? ` ${context}` : ''} permanently deleted by ${actor.email}: ` +
        leads.map((l) => `#${l.leadNumber}`).join(', '),
    );

    await this.leadNotifications.notifyBulkDeleted(
      {
        organizationId: actor.organizationId,
        count: leads.length,
        context,
        sampleNames: leads.slice(0, 5).map((l) => l.fullName),
        affectedUserIds: [...new Set(leads.flatMap((l) => [l.assignedToId, l.assignedTo?.managerId]))],
      },
      await this.actorSummary(actor),
    );

    return ids;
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
      include: { assignedTo: { select: { id: true, managerId: true, role: true } } },
    });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    if (!canChangeLeadStatus(actor, lead)) {
      throw new ForbiddenException("You do not have permission to change this lead's status");
    }

    // "Site visit done" is set by recording the visit (with its photo), never on its own.
    if (newStatus === LeadStatus.IN_PROGRESS && progressStage === LeadProgressStage.SITE_VISIT_DONE) {
      throw new BadRequestException('Record the site visit, with its photo, to move a lead to "Site visit done"');
    }

    // The time a site visit is booked for, kept on the lead's follow-up fields.
    const scheduledVisitAt =
      newStatus === LeadStatus.IN_PROGRESS && progressStage === LeadProgressStage.SITE_VISIT_SCHEDULED && dto.siteVisitAt
        ? new Date(dto.siteVisitAt)
        : null;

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
        ...(scheduledVisitAt ? { siteVisitDate: scheduledVisitAt, visitStatus: VisitStatus.SCHEDULED } : {}),
      },
    });

    const stageNote =
      newStatus === LeadStatus.IN_PROGRESS
        ? ` (stage: ${progressStage === LeadProgressStage.OTHER ? progressStageNote : progressStage}${
            scheduledVisitAt ? `, visit on ${formatBusinessDateTime(scheduledVisitAt)}` : ''
          })`
        : '';

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.STATUS_UPDATED,
        description: isSameStatus
          ? `Progress stage updated${stageNote} by ${actor.email}`
          : `Status changed from ${previousStatus} to ${newStatus}${stageNote} by ${actor.email}`,
        performedById: actor.userId,
        metadata: {
          previousStatus,
          newStatus,
          progressStage: progressStage ?? null,
          progressStageNote: progressStageNote ?? null,
          ...(scheduledVisitAt ? { siteVisitAt: scheduledVisitAt.toISOString() } : {}),
        },
      },
    });

    // My To-Do: a booked visit becomes (or moves) the lead's site-visit task;
    // a closed lead has nothing left to follow up.
    if (scheduledVisitAt) {
      await this.autoTasks.sync(TaskType.SITE_VISIT, updated, actor.userId, scheduledVisitAt, dto.reminderOffsetsMinutes);
    }
    if (!isSameStatus && (newStatus === LeadStatus.CONVERTED || newStatus === LeadStatus.LOST)) {
      await this.autoTasks.cancelAll(lead.id);
    }

    if (!isSameStatus && newStatus === LeadStatus.LOST && lead.assignedToId) {
      const organization = await this.prisma.organization.findUnique({
        where: { id: actor.organizationId },
        select: { autoReallocateLostLeads: true },
      });
      if (organization?.autoReallocateLostLeads) {
        const reallocated = await this.reallocateLostLead(
          updated,
          lead.assignedToId,
          `auto-shuffle (org setting)`,
          null,
          lead.assignedTo?.role,
        );
        if (reallocated) {
          return reallocated;
        }
      }
    }

    return updated;
  }

  /**
   * Updates follow-up tracking fields (last contact, next follow-up, site
   * visit, budget, plot size, booking probability/value, objections, etc). Same access rule as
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

    const budgetMin = dto.budgetMin !== undefined ? dto.budgetMin : lead.budgetMin?.toNumber() ?? null;
    const budgetMax = dto.budgetMax !== undefined ? dto.budgetMax : lead.budgetMax?.toNumber() ?? null;
    if (budgetMin != null && budgetMax != null && budgetMin > budgetMax) {
      throw new BadRequestException('budgetMin cannot be more than budgetMax');
    }

    const plotSize = dto.plotSizeSqFt !== undefined ? dto.plotSizeSqFt : lead.plotSizeSqFt;
    const plotSizeMax = dto.plotSizeMaxSqFt !== undefined ? dto.plotSizeMaxSqFt : lead.plotSizeMaxSqFt;
    if (plotSizeMax != null && (plotSize == null || plotSize > plotSizeMax)) {
      throw new BadRequestException('plotSizeMaxSqFt needs a plotSizeSqFt that is not more than it');
    }

    // undefined leaves a date as it is; null clears it.
    const toDate = (value: string | null | undefined) => (value == null ? value : new Date(value));

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        ...(dto.alternatePhones !== undefined ? alternatePhoneFields(lead.phone, dto.alternatePhones) : {}),
        lastContactedAt: toDate(dto.lastContactedAt),
        nextFollowUpAt: toDate(dto.nextFollowUpAt),
        siteVisitDate: toDate(dto.siteVisitDate),
        visitStatus: dto.visitStatus,
        leadTemperature: dto.leadTemperature,
        purpose: dto.purpose,
        plotSizeSqFt: dto.plotSizeSqFt,
        plotSizeMaxSqFt: dto.plotSizeMaxSqFt,
        budgetMin: dto.budgetMin,
        budgetMax: dto.budgetMax,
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

    await this.syncFollowUpTasks(actor, lead, updated, dto);

    return updated;
  }

  /**
   * Keeps My To-Do in step with a follow-up save: the next follow-up date
   * and a booked site visit each become (or move) a task for the lead's
   * assignee. A date that didn't change only makes a task when reminder
   * times are given for a date still ahead — so re-saving an old lead never
   * fills To-Do with overdue tasks.
   */
  private async syncFollowUpTasks(actor: AuthenticatedUser, before: Lead, after: Lead, dto: UpdateLeadFollowUpDto) {
    const now = Date.now();
    const ahead = (d: Date | null) => d !== null && d.getTime() > now;

    const followUpMoved = dto.nextFollowUpAt !== undefined && !sameTime(before.nextFollowUpAt, after.nextFollowUpAt);
    if (followUpMoved || (dto.followUpReminderOffsetsMinutes && ahead(after.nextFollowUpAt))) {
      await this.autoTasks.sync(
        TaskType.FOLLOW_UP,
        after,
        actor.userId,
        after.nextFollowUpAt,
        dto.followUpReminderOffsetsMinutes,
      );
    }

    if (after.visitStatus === VisitStatus.DONE) {
      if (dto.visitStatus === VisitStatus.DONE) await this.autoTasks.complete(after.id, TaskType.SITE_VISIT);
      return;
    }
    const visitChanged =
      (dto.siteVisitDate !== undefined && !sameTime(before.siteVisitDate, after.siteVisitDate)) ||
      (dto.visitStatus !== undefined && dto.visitStatus !== before.visitStatus);
    if (!visitChanged && !(dto.siteVisitReminderOffsetsMinutes && ahead(after.siteVisitDate))) return;

    const booked = after.visitStatus !== VisitStatus.CANCELLED ? after.siteVisitDate : null;
    await this.autoTasks.sync(TaskType.SITE_VISIT, after, actor.userId, booked, dto.siteVisitReminderOffsetsMinutes);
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
      include: { assignedTo: { select: { id: true, role: true } } },
    });

    const results: { leadId: string; reassignedToId: string | null }[] = [];
    for (const lead of lostLeads) {
      if (!lead.assignedToId) continue;
      const reallocated = await this.reallocateLostLead(
        lead,
        lead.assignedToId,
        `manual shuffle by ${actor.email}`,
        teamManagerId,
        lead.assignedTo?.role,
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
   * that Manager's team; `holderRole` is the role of whoever lost it.
   */
  private async reallocateLostLead(
    lead: Lead,
    excludeUserId: string,
    reason: string,
    teamManagerId: string | null = null,
    holderRole?: UserRole | null,
  ): Promise<Lead | null> {
    const newAssigneeId = await this.allocationService.selectReassignee(
      lead.organizationId,
      excludeUserId,
      lead.projectId,
      reallocationPool(lead.intakeChannel, holderRole),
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
    await this.autoTasks.moveToAssignee([lead.id], newAssigneeId);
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
