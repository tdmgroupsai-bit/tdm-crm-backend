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
  teamLeadWhere,
} from '../../../common/utils/lead-scope.util';
import { hasPermission, isBelowActor, isOrgWide, teamUserIds } from '../../../common/access/access.util';
import { TAKEOVER_FROM_CODES } from '../../../common/access/designations';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { UpdateLeadStatusDto } from '../dto/update-lead-status.dto';
import { UpdateLeadFollowUpDto } from '../dto/update-lead-followup.dto';
import { UpdateLeadDetailsDto } from '../dto/update-lead-details.dto';
import { LeadAllocationService, projectTeamActionNeeded } from './lead-allocation.service';
import { LeadProjectMatcherService } from './lead-project-matcher.service';
import { alternatePhoneFields, formatLeadNumber, formatSourceLabel, LeadDedupService, normalizePhone } from './lead-dedup.service';
import { LeadChangeActor, LeadFieldChange, LeadNotificationsService } from './lead-notifications.service';
import { LeadAutoTasksService } from './lead-auto-tasks.service';
import { actorTeamUserWhere, isTeamMember } from '../utils/lead-team.util';
import { CLEARED_CONVERSION, conversionCredit } from '../utils/lead-conversion.util';

/**
 * Who may move a lead through its statuses (and record its site visits):
 * whoever can work on it — its assignee, anyone above them, the org-wide
 * people and its collaborators (pass the lead's collaborators so they count).
 */
export function canChangeLeadStatus(
  actor: AuthenticatedUser,
  lead: Pick<Lead, 'assignedToId'> & {
    assignedTo?: { managerId: string | null } | null;
    collaborators?: { userId: string }[];
  },
): boolean {
  return hasFullLeadAccess(actor, lead);
}

/**
 * Whether the lead's holder is in the actor's team (or the actor is
 * org-wide) — the reach for reassigning and deleting. Unlike
 * `hasFullLeadAccess`, being a collaborator doesn't count, and nobody but
 * org-wide people can act on an unassigned lead.
 */
function holdsInTeam(
  actor: AuthenticatedUser,
  lead: { assignedToId: string | null; assignedTo?: { managerId: string | null } | null },
): boolean {
  if (isOrgWide(actor)) return true;
  if (!lead.assignedToId) return false;
  return hasFullLeadAccess(actor, { assignedToId: lead.assignedToId, assignedTo: lead.assignedTo });
}

/**
 * Whether the actor can ask to take this lead over (an SRM/RM taking a lead
 * from an SE/SSE below them — see the People module's approvals): it must
 * still be open and held by someone below them whose designation allows it.
 */
function canRequestTakeover(
  actor: AuthenticatedUser,
  lead: Pick<Lead, 'status' | 'assignedToId'> & { assignedTo: { designation?: { code: string } | null } | null },
): boolean {
  return (
    hasPermission(actor, 'leads.takeover') &&
    lead.status !== LeadStatus.CONVERTED &&
    lead.status !== LeadStatus.LOST &&
    !!lead.assignedToId &&
    TAKEOVER_FROM_CODES.includes(lead.assignedTo?.designation?.code ?? '') &&
    isBelowActor(actor, lead.assignedToId)
  );
}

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

// Who a lead is with, as shown on the lead list and detail page.
const ASSIGNEE_SUMMARY = {
  select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true },
} satisfies Prisma.UserDefaultArgs;

// Just enough of a lead's collaborators to tell whether the actor is one.
const COLLABORATOR_IDS = { select: { userId: true } } satisfies Prisma.Lead$collaboratorsArgs;

// A lead's collaborators as the detail page and the collaborator endpoints show them, first added first.
const LEAD_COLLABORATORS = {
  select: {
    userId: true,
    note: true,
    createdAt: true,
    user: { select: { firstName: true, lastName: true, designation: { select: { name: true } } } },
    addedBy: { select: { id: true, firstName: true, lastName: true } },
  },
  orderBy: { createdAt: 'asc' },
} satisfies Prisma.Lead$collaboratorsArgs;

type LeadCollaboratorRow = Prisma.LeadCollaboratorGetPayload<typeof LEAD_COLLABORATORS>;

/** Someone working on a lead alongside its assignee — they get no credit for it. */
export interface LeadCollaboratorView {
  userId: string;
  name: string;
  designationName: string | null;
  note: string | null;
  addedBy: { id: string; name: string };
  createdAt: Date;
}

function toCollaboratorView(c: LeadCollaboratorRow): LeadCollaboratorView {
  return {
    userId: c.userId,
    name: `${c.user.firstName} ${c.user.lastName}`,
    designationName: c.user.designation?.name ?? null,
    note: c.note,
    addedBy: { id: c.addedBy.id, name: `${c.addedBy.firstName} ${c.addedBy.lastName}` },
    createdAt: c.createdAt,
  };
}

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
    // else needs the reassign permission, and stays inside the actor's team.
    if (assignedToId && !selfAssigned) {
      this.assertCanAssign(actor);
      await this.findAssignTarget(actor, assignedToId);
    } else if (assignedToId) {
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

    // Portal leads are hot leads — tagged and routed by project the same way
    // as LeadsWebhookService.ingest.
    const project = await this.projectMatcher.matchPlatformLead(organizationId, { propertyInterest: dto.propertyInterest });
    const allocation = await this.allocationService.allocate(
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
        }${assignedToId ? ' and auto-assigned' : ''}`,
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

    // Only leads held by the actor or someone in their team (at any depth)
    // — anything else (another team's lead, or an unassigned one) is for the
    // org-wide people. That includes taking back a lead auto-allocated to
    // someone in their team.
    if (!holdsInTeam(actor, lead)) {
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
      where: { AND: [{ id: { in: ids }, organizationId: actor.organizationId }, teamLeadWhere(actor)] },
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
   * access (unless they kept the leads themselves), the leads' open
   * follow-up / site-visit To-Do tasks go to the new assignee, and the new
   * assignee stops being listed as a collaborator on them (they hold them now).
   */
  private async afterHandover(actor: AuthenticatedUser, leadIds: string[], assigneeId: string): Promise<void> {
    if (assigneeId !== actor.userId) {
      await this.recordHandovers(leadIds, actor.userId);
    }
    await this.autoTasks.moveToAssignee(leadIds, assigneeId);
    for (const chunk of chunked(leadIds)) {
      await this.prisma.leadCollaborator.deleteMany({ where: { leadId: { in: chunk }, userId: assigneeId } });
    }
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
    if (!hasPermission(actor, 'leads.reassign')) {
      throw new ForbiddenException('Your designation cannot assign leads to other people');
    }
  }

  /**
   * Who a lead is being handed to: an active user in the org. Org-wide
   * people can move any lead to anyone in the organization; everyone else
   * to themselves or someone in their own team (at any depth) — never
   * straight into another team.
   */
  private async findAssignTarget(actor: AuthenticatedUser, assignedToId: string): Promise<AssignTarget> {
    const target = await this.prisma.user.findFirst({
      where: { id: assignedToId, organizationId: actor.organizationId, isActive: true, isDeleted: false },
      select: { id: true, firstName: true, lastName: true, role: true, managerId: true },
    });
    if (!target) {
      throw new BadRequestException('assignedToId does not reference an active user in your organization');
    }

    if (!isTeamMember(actor, target)) {
      throw new ForbiddenException('You can only assign a lead to yourself or someone in your team');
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
        assignedTo: ASSIGNEE_SUMMARY,
        project: PROJECT_SUMMARY,
        interestedProjects: INTERESTED_PROJECTS,
        importBatch: IMPORT_BATCH_SUMMARY,
        collaborators: COLLABORATOR_IDS,
      },
      orderBy: { createdAt: 'desc' },
    });
    return leads.map(({ collaborators, ...lead }) => ({
      ...flattenInterestedProjects(lead),
      viewOnly: !hasFullLeadAccess(actor, { ...lead, collaborators }),
    }));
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
        assignedTo: ASSIGNEE_SUMMARY,
        project: PROJECT_SUMMARY,
        interestedProjects: INTERESTED_PROJECTS,
        collaborators: COLLABORATOR_IDS,
        handovers: { where: { userId: actor.userId }, select: { firstHandedAt: true, lastHandedAt: true } },
        activityLogs: { orderBy: { createdAt: 'desc' }, take: 1, select: { type: true, description: true, createdAt: true } },
      },
    });

    return leads
      .map(({ handovers, activityLogs, collaborators, ...lead }) => ({
        ...flattenInterestedProjects(lead),
        viewOnly: !hasFullLeadAccess(actor, { ...lead, collaborators }),
        handedOverAt: handovers[0]?.lastHandedAt ?? null,
        lastActivity: activityLogs[0] ?? null,
      }))
      .sort((a, b) => (b.handedOverAt?.getTime() ?? 0) - (a.handedOverAt?.getTime() ?? 0));
  }

  /**
   * How many leads have come in since the caller last opened the Leads list
   * — drives the "new" dot on the Leads nav item. Org-wide people count
   * every new lead in the org; everyone else counts leads newly allocated
   * into what `findAll` shows them (their own and their team's), including
   * reassignments.
   */
  async countUnseen(actor: AuthenticatedUser): Promise<number> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { leadsSeenAt: true },
    });
    if (!user) return 0;

    return this.prisma.lead.count({
      where: {
        organizationId: actor.organizationId,
        ...(isOrgWide(actor)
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
        // The list's scope — their own team's leads and the ones they
        // collaborate on, never another team's (or an unassigned) lead unless
        // they're org-wide — plus, view-only, leads they handed over and
        // leads interested in a project they're on the team of.
        ...leadReadableWhere(actor),
      },
      include: {
        // Who made each change, for history such as the lead's past remarks.
        activityLogs: {
          orderBy: { createdAt: 'desc' },
          include: { performedBy: { select: { firstName: true, lastName: true } } },
        },
        assignedTo: {
          select: { ...ASSIGNEE_SUMMARY.select, designation: { select: { code: true, name: true } } },
        },
        collaborators: LEAD_COLLABORATORS,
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

    const { collaborators = [], assignedTo, ...rest } = lead;
    return {
      ...flattenInterestedProjects(rest),
      assignedTo: assignedTo ? { ...assignedTo, designation: assignedTo.designation ?? null } : null,
      collaborators: collaborators.map(toCollaboratorView),
      // Opened only to track it: no edits, stage changes or follow-ups.
      viewOnly: !hasFullLeadAccess(actor, lead),
      canRequestTakeover: canRequestTakeover(actor, lead),
      activityLogs: await this.withUserNames(actor.organizationId, lead.activityLogs),
    };
  }

  /**
   * The lead, if the actor may edit or delete its record. Editing: whoever
   * can work on it — its assignee, anyone above them, the org-wide people
   * and its collaborators. Deleting: only with the leads.delete permission,
   * and only a lead held in the actor's own team (any lead, when org-wide).
   */
  private async findManageableLead(actor: AuthenticatedUser, leadId: string, action: 'edit' | 'delete') {
    if (action === 'delete') this.assertCanDelete(actor);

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
        collaborators: COLLABORATOR_IDS,
      },
    });
    if (!lead || (action === 'delete' && !holdsInTeam(actor, lead))) {
      throw new NotFoundException('Lead not found');
    }
    return lead;
  }

  private assertCanDelete(actor: AuthenticatedUser): void {
    if (!hasPermission(actor, 'leads.delete')) {
      throw new ForbiddenException('Your designation cannot delete leads');
    }
  }

  private async actorSummary(actor: AuthenticatedUser): Promise<LeadChangeActor> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { firstName: true, lastName: true, designation: { select: { name: true } } },
    });
    return {
      id: actor.userId,
      role: actor.role,
      name: user ? `${user.firstName} ${user.lastName}` : actor.email,
      title: user?.designation?.name ?? null,
    };
  }

  /**
   * Edits a lead's own details — name, numbers, email, project, interest,
   * budget, referral — for whoever can work on the lead (see
   * findManageableLead). The change is logged on the lead's timeline and
   * oversight (the org-wide people and the assignee's seniors) is notified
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

    await this.leadNotifications.notifyDetailsUpdated(updated, await this.actorSummary(actor), changes);

    return this.findOne(actor, lead.id);
  }

  /**
   * Permanently deletes a lead — for those whose designation can delete
   * leads: any lead in the org when org-wide, otherwise the leads held in
   * their own team, whatever their status or source (see findManageableLead).
   * Its activity log and check-out report entries cascade with it and its
   * WhatsApp chat is deleted alongside it; tasks and employee activities that
   * pointed at it are kept, just unlinked (their leadId is SET NULL by the
   * foreign key). Oversight is notified with a snapshot of what was removed.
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
   * as `remove`: any lead when org-wide, otherwise the leads held in their
   * team). Any others are skipped, not failed.
   */
  async removeMany(actor: AuthenticatedUser, leadIds: string[]) {
    this.assertCanDelete(actor);
    const ids = [...new Set(leadIds)];
    const deletedIds = await this.deleteLeads(actor, { id: { in: ids } }, null);
    return { attempted: ids.length, deleted: deletedIds.length, skipped: ids.length - deletedIds.length, deletedIds };
  }

  /**
   * Deletes, in one go, every lead that came from one uploaded Excel sheet —
   * for someone who isn't org-wide, the ones held in their own team. The
   * upload itself stays in the upload history (with its original file).
   */
  async removeImportBatchLeads(actor: AuthenticatedUser, batchId: string) {
    this.assertCanDelete(actor);
    const batch = await this.prisma.leadImportBatch.findFirst({
      where: { id: batchId, organizationId: actor.organizationId },
      select: { id: true, fileName: true },
    });
    if (!batch) {
      throw new NotFoundException('Upload not found');
    }

    const deletedIds = await this.deleteLeads(actor, { importBatchId: batch.id }, `from the sheet ${batch.fileName}`);
    // Left over: other teams' leads, when someone cleared their own team's share.
    const remaining = await this.prisma.lead.count({ where: { importBatchId: batch.id } });
    return { batchId: batch.id, fileName: batch.fileName, deleted: deletedIds.length, remaining, deletedIds };
  }

  /**
   * Deletes the org's leads matching `where` that the actor may delete, the
   * same way `remove` deletes one (WhatsApp chat first, then the lead), all
   * in one transaction. Sends one summary notification instead of one per
   * lead. Returns the ids actually deleted.
   */
  private async deleteLeads(actor: AuthenticatedUser, where: Prisma.LeadWhereInput, context: string | null): Promise<string[]> {
    const leads = await this.prisma.lead.findMany({
      // `findManageableLead`'s delete rule as a query filter: the leads held in the actor's team.
      where: { AND: [where, { organizationId: actor.organizationId }, teamLeadWhere(actor)] },
      select: { id: true, leadNumber: true, fullName: true, assignedToId: true },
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
        affectedUserIds: [...new Set(leads.map((l) => l.assignedToId))],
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
      include: { assignedTo: { select: { id: true, managerId: true } }, collaborators: COLLABORATOR_IDS },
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

    // Monthly conversion targets count a sale in the month it closed, and
    // team/region reports credit it to whoever held it then and the seniors
    // above them at that moment. Leaving Converted takes the sale back out.
    const conversion = isSameStatus
      ? {}
      : newStatus === LeadStatus.CONVERTED
        ? { convertedAt: new Date(), ...(await conversionCredit(this.prisma, lead.assignedToId)) }
        : CLEARED_CONVERSION;

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        status: newStatus,
        progressStage: newStatus === LeadStatus.IN_PROGRESS ? progressStage : null,
        progressStageNote: newStatus === LeadStatus.IN_PROGRESS ? progressStageNote ?? null : null,
        ...conversion,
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
   * visit, budget, plot size, booking probability/value, objections, etc).
   * Same access rule as `updateStatus`: whoever can work on the lead — its
   * assignee, anyone above them, the org-wide people and its collaborators.
   */
  async updateFollowUp(actor: AuthenticatedUser, leadId: string, dto: UpdateLeadFollowUpDto): Promise<Lead> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: { assignedTo: { select: { id: true, managerId: true } }, collaborators: COLLABORATOR_IDS },
    });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    if (!hasFullLeadAccess(actor, lead)) {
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
   * One row per person in the actor's team who works leads (the whole
   * organization for org-wide people): lead volume, visit/booking activity,
   * conversion rates, sales credited to them and the leads they collaborate
   * on. Needs the reports.view permission.
   *
   * `conversions` counts by the credit fixed when each lead was converted
   * (`convertedById`), so a sale stays with whoever closed it even after the
   * lead is reassigned; leads converted before that was recorded count for
   * their current assignee.
   */
  async getTeamPerformance(actor: AuthenticatedUser) {
    if (!hasPermission(actor, 'reports.view')) {
      throw new ForbiddenException('Your designation cannot view team performance');
    }

    const executives = await this.prisma.user.findMany({
      where: {
        AND: [
          { organizationId: actor.organizationId, isActive: true, isDeleted: false },
          actorTeamUserWhere(actor),
          {
            OR: [
              { designation: { receivesLeads: true } },
              { designationId: null, role: { in: [UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT] } },
            ],
          },
        ],
      },
      select: { id: true, firstName: true, lastName: true, role: true, designation: { select: { code: true, name: true } } },
      orderBy: { firstName: 'asc' },
    });

    if (executives.length === 0) {
      return [];
    }

    const executiveIds = executives.map((e) => e.id);
    const [leads, converted, collaborations] = await Promise.all([
      this.prisma.lead.findMany({
        where: { organizationId: actor.organizationId, assignedToId: { in: executiveIds } },
        select: {
          assignedToId: true,
          status: true,
          leadTemperature: true,
          visitStatus: true,
          bookingStatus: true,
          bookingValue: true,
          nextFollowUpAt: true,
        },
      }),
      this.prisma.lead.findMany({
        where: {
          organizationId: actor.organizationId,
          status: LeadStatus.CONVERTED,
          OR: [{ convertedById: { in: executiveIds } }, { convertedById: null, assignedToId: { in: executiveIds } }],
        },
        select: { convertedById: true, assignedToId: true },
      }),
      this.prisma.leadCollaborator.groupBy({
        by: ['userId'],
        where: { userId: { in: executiveIds }, lead: { organizationId: actor.organizationId } },
        _count: { _all: true },
      }),
    ]);

    const conversionsBy = new Map<string, number>();
    for (const l of converted) {
      const creditedTo = l.convertedById ?? l.assignedToId!;
      conversionsBy.set(creditedTo, (conversionsBy.get(creditedTo) ?? 0) + 1);
    }
    const collaborationsBy = new Map(collaborations.map((c) => [c.userId, c._count._all]));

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
        designation: exec.designation ? { code: exec.designation.code, name: exec.designation.name } : null,
        totalLeads,
        hotLeads,
        visitsPlanned,
        visitsDone,
        bookings,
        bookingValue,
        overdueFollowUps,
        conversions: conversionsBy.get(exec.id) ?? 0,
        collaboratingOn: collaborationsBy.get(exec.id) ?? 0,
        visitConversionPct: visitsPlanned > 0 ? round1((visitsDone / visitsPlanned) * 100) : 0,
        leadToBookingPct: totalLeads > 0 ? round1((bookings / totalLeads) * 100) : 0,
      };
    });
  }

  /**
   * Bulk "shuffle" action for Manual mode: reassigns the given lost leads (or
   * every currently-lost lead in scope, if `leadIds` is omitted) to a
   * different person who receives leads — never back to whoever lost it,
   * and preferably someone in that person's own team (see
   * LeadAllocationService.selectReassignee). Needs the leads.reassign
   * permission. Someone who isn't org-wide shuffles only the lost leads held
   * in their team, handed only to someone else in it; org-wide people any
   * lost lead in the organization.
   */
  async shuffleLostLeads(actor: AuthenticatedUser, leadIds?: string[]) {
    this.assertCanAssign(actor);
    const withinUserIds = isOrgWide(actor) ? null : teamUserIds(actor);

    const lostLeads = await this.prisma.lead.findMany({
      where: {
        AND: [
          { organizationId: actor.organizationId, status: LeadStatus.LOST, ...(leadIds ? { id: { in: leadIds } } : {}) },
          teamLeadWhere(actor),
        ],
      },
    });

    const results: { leadId: string; reassignedToId: string | null }[] = [];
    for (const lead of lostLeads) {
      if (!lead.assignedToId) continue;
      const reallocated = await this.reallocateLostLead(
        lead,
        lead.assignedToId,
        `manual shuffle by ${actor.email}`,
        withinUserIds,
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
   * Hands a lost lead to a different person who receives leads (excluding
   * whoever just lost it) and flips it back to ASSIGNED so it re-enters the
   * new owner's active pipeline. Returns null (leaving the lead LOST) if no
   * one else is eligible right now. `withinUserIds` keeps the lead inside
   * that team (the shuffling person's).
   */
  private async reallocateLostLead(
    lead: Lead,
    excludeUserId: string,
    reason: string,
    withinUserIds: string[] | null = null,
  ): Promise<Lead | null> {
    const newAssigneeId = await this.allocationService.selectReassignee(
      lead.organizationId,
      excludeUserId,
      lead.projectId,
      withinUserIds,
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
    await this.prisma.leadCollaborator.deleteMany({ where: { leadId: lead.id, userId: newAssigneeId } });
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

  // --- Collaborators ----------------------------------------------------------

  /** A lead's collaborators, first added first — for anyone who can open the lead. */
  async listCollaborators(actor: AuthenticatedUser, leadId: string): Promise<LeadCollaboratorView[]> {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, organizationId: actor.organizationId, ...leadReadableWhere(actor) },
      select: { collaborators: LEAD_COLLABORATORS },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }
    return lead.collaborators.map(toCollaboratorView);
  }

  /**
   * Marks someone as working on a lead alongside its assignee: they can see
   * and work on it like the assignee does (status, follow-ups, details), but
   * the sale stays credited to the assignee. Whoever can work on the lead may
   * add any active member of the organization other than its assignee. The
   * collaborator is notified and the lead's timeline notes it. Returns the
   * lead's collaborators.
   */
  async addCollaborator(
    actor: AuthenticatedUser,
    leadId: string,
    userId: string,
    note?: string | null,
  ): Promise<LeadCollaboratorView[]> {
    const lead = await this.findWorkableLead(actor, leadId);
    if (userId === lead.assignedToId) {
      throw new BadRequestException('This person already holds the lead');
    }
    const user = await this.prisma.user.findFirst({
      where: { id: userId, organizationId: actor.organizationId, isActive: true, isDeleted: false },
      select: { firstName: true, lastName: true },
    });
    if (!user) {
      throw new BadRequestException('userId does not reference an active user in your organization');
    }
    const name = `${user.firstName} ${user.lastName}`;
    const alreadyThere = () => new ConflictException(`${name} is already a collaborator on this lead`);
    if (lead.collaborators.some((c) => c.userId === userId)) {
      throw alreadyThere();
    }

    const cleanNote = note?.trim() || null;
    try {
      await this.prisma.leadCollaborator.create({
        data: { leadId: lead.id, userId, addedById: actor.userId, note: cleanNote },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw alreadyThere();
      throw error;
    }

    const before = lead.collaborators.map((c) => `${c.user.firstName} ${c.user.lastName}`);
    await this.logCollaboratorChange(actor, lead.id, `${name} added as a collaborator`, before, [...before, name], {
      collaboratorAddedId: userId,
      note: cleanNote,
    });
    await this.leadNotifications.notifyCollaboratorAdded(lead, userId, await this.actorSummary(actor), cleanNote);

    return this.collaboratorViews(lead.id);
  }

  /** Takes someone off a lead's collaborators (anyone who can work on the lead, the collaborator included). */
  async removeCollaborator(actor: AuthenticatedUser, leadId: string, userId: string): Promise<LeadCollaboratorView[]> {
    const lead = await this.findWorkableLead(actor, leadId);
    const removed = lead.collaborators.find((c) => c.userId === userId);
    if (!removed) {
      throw new NotFoundException('That person is not a collaborator on this lead');
    }

    await this.prisma.leadCollaborator.deleteMany({ where: { leadId: lead.id, userId } });

    const name = (c: (typeof lead.collaborators)[number]) => `${c.user.firstName} ${c.user.lastName}`;
    const before = lead.collaborators.map(name);
    await this.logCollaboratorChange(
      actor,
      lead.id,
      `${name(removed)} removed as a collaborator`,
      before,
      lead.collaborators.filter((c) => c.userId !== userId).map(name),
      { collaboratorRemovedId: userId },
    );

    return this.collaboratorViews(lead.id);
  }

  /** The lead, if the actor can work on it (not just view it). */
  private async findWorkableLead(actor: AuthenticatedUser, leadId: string) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, organizationId: actor.organizationId, ...leadReadableWhere(actor) },
      select: {
        id: true,
        organizationId: true,
        leadNumber: true,
        fullName: true,
        assignedToId: true,
        assignedTo: { select: { managerId: true } },
        collaborators: { select: { userId: true, user: { select: { firstName: true, lastName: true } } } },
      },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }
    if (!hasFullLeadAccess(actor, lead)) {
      throw new ForbiddenException('You can only view this lead — ask someone in its team to change its collaborators');
    }
    return lead;
  }

  private async collaboratorViews(leadId: string): Promise<LeadCollaboratorView[]> {
    const rows = await this.prisma.leadCollaborator.findMany({ where: { leadId }, ...LEAD_COLLABORATORS });
    return rows.map(toCollaboratorView);
  }

  /** A collaborator change on the lead's timeline, shaped like a details edit (from → to). */
  private async logCollaboratorChange(
    actor: AuthenticatedUser,
    leadId: string,
    summary: string,
    before: string[],
    after: string[],
    extra: Record<string, string | null>,
  ): Promise<void> {
    const list = (names: string[]) => (names.length ? names.join(', ') : '—');
    await this.prisma.leadActivityLog.create({
      data: {
        leadId,
        type: LeadActivityType.DETAILS_UPDATED,
        description: `${summary} by ${actor.email}`,
        performedById: actor.userId,
        metadata: { changes: [{ label: 'Collaborators', from: list(before), to: list(after) }], ...extra },
      },
    });
  }
}
