import { Injectable, Logger } from '@nestjs/common';
import {
  AttendanceStatus,
  LeadAllocationMode,
  LeadAllocationPool,
  LeadIntakeChannel,
  LeadStatus,
  LeaveStatus,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

function startOfDay(input: Date = new Date()): Date {
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Hot leads from portals/ads and WhatsApp leads are a Manager's to handle; every other channel goes to Presales. */
export function allocationPoolFor(channel: LeadIntakeChannel | null | undefined): LeadAllocationPool {
  return channel === LeadIntakeChannel.PLATFORM || channel === LeadIntakeChannel.WHATSAPP
    ? LeadAllocationPool.MANAGER
    : LeadAllocationPool.PRESALES;
}

/**
 * Where a Manager allocation looked, so the caller can tell an Admin what to
 * fix. `assigneeId` says whether anyone was actually picked.
 *  PROJECT_TEAM              one of the project's own Managers
 *  PROJECT_TEAM_UNAVAILABLE  the project has Managers, but all are absent or
 *                            on leave today — the lead stays unassigned
 *                            rather than leaving the project's team
 *  NO_PROJECT_TEAM           the project has no Managers yet — rotated across
 *                            every Manager in the organization instead
 *  ORG_WIDE                  no project involved, or project-wise routing is
 *                            off for the lead's channel
 *  AUTOPILOT_OFF             auto-allocation is switched off
 */
export type ManagerAllocationOutcome =
  | 'PROJECT_TEAM'
  | 'PROJECT_TEAM_UNAVAILABLE'
  | 'NO_PROJECT_TEAM'
  | 'ORG_WIDE'
  | 'AUTOPILOT_OFF';

export interface ManagerAllocation {
  assigneeId: string | null;
  outcome: ManagerAllocationOutcome;
}

/**
 * What an Admin has to sort out when a project lead couldn't simply go to
 * its project's Managers — added to their "new lead" notification. Null when
 * there's nothing to do.
 */
export function projectTeamActionNeeded(
  { assigneeId, outcome }: ManagerAllocation,
  projectName: string,
): string | null {
  if (outcome === 'NO_PROJECT_TEAM') {
    return (
      `Project ${projectName} has no managers yet${assigneeId ? ', so the lead went to the general manager rotation' : ''}. ` +
      `Add managers to the project so its leads go to them.`
    );
  }
  if (outcome === 'PROJECT_TEAM_UNAVAILABLE') {
    return (
      `Every manager on project ${projectName} is absent or on leave today, so the lead is waiting unassigned. ` +
      `Assign it to someone, and consider adding more managers to the project.`
    );
  }
  return null;
}

const POOL_ROLE: Record<LeadAllocationPool, UserRole> = {
  PRESALES: UserRole.PRESALES,
  MANAGER: UserRole.MANAGER,
};

export interface TeamSplitTeam {
  managerId: string | null;
  managerName: string | null;
  members: { id: string; name: string }[];
}

/** Who one uploaded lead goes to, and the team that puts them in (their Manager's, or their own if they are one). */
export interface UploadAssignee {
  userId: string;
  name: string;
  team: TeamSplitTeam;
}

/** Hands out the assignees for one Excel upload, lead by lead. */
export interface UploadSplitter {
  next(): UploadAssignee | null;
}

/** The Managers an Excel upload was shared with, and whether each one's part is spread across their presales team too. */
export interface UploadManagerPick {
  ids: string[];
  withTeams: boolean;
}

/**
 * Hands out assignees for one Excel upload: every team gets an equal share
 * of the leads whatever its size, and within a team the leads rotate across
 * its members. A team is a Manager's presales, the Manager with their
 * presales, or the Manager alone — see createTeamSplitter.
 */
export class TeamSplitter implements UploadSplitter {
  private turn = 0;
  private readonly memberTurn: number[];

  constructor(readonly teams: TeamSplitTeam[]) {
    this.memberTurn = teams.map(() => 0);
  }

  /** The next lead's assignee, or null when there's no one to hand leads to. */
  next(): UploadAssignee | null {
    if (this.teams.length === 0) return null;
    const teamIndex = this.turn++ % this.teams.length;
    const team = this.teams[teamIndex];
    const member = team.members[this.memberTurn[teamIndex]++ % team.members.length];
    return { userId: member.id, name: member.name, team };
  }
}

/** One person's part of a custom split: how many of the sheet's leads they get. */
export interface UploadQuota extends UploadAssignee {
  count: number;
}

/**
 * Hands out an Excel upload's leads by the numbers the uploader gave each
 * person. Whoever is furthest behind their number goes next, so everyone's
 * leads come from across the whole sheet, and a sheet that turns out short
 * (duplicates, unreadable rows) leaves everyone short in proportion rather
 * than the last person empty-handed.
 */
export class QuotaSplitter implements UploadSplitter {
  private readonly given: number[];

  constructor(private readonly quotas: UploadQuota[]) {
    this.given = quotas.map(() => 0);
  }

  /** The next lead's assignee, or null once everyone has their number. */
  next(): UploadAssignee | null {
    let pick = -1;
    let leastFilled = 1;
    this.quotas.forEach((quota, i) => {
      const filled = this.given[i] / quota.count;
      if (filled < leastFilled) {
        leastFilled = filled;
        pick = i;
      }
    });
    if (pick < 0) return null;
    this.given[pick]++;
    const { userId, name, team } = this.quotas[pick];
    return { userId, name, team };
  }
}

/**
 * Handles automatic assignment of newly created/ingested leads.
 *
 * Strategy is a persisted-cursor round robin: for a given rotation scope
 * (an organization, or a single project when the org is PROJECT_WISE) we
 * remember the last user a lead was handed to in `LeadAllocationState`, and
 * the next lead goes to whoever is next after them in a fixed, deterministic
 * ordering of eligible PRESALES users. This guarantees every eligible member
 * gets an equal share over time regardless of how fast they close leads.
 * Hot leads from portal/ad platforms rotate the same way across Managers,
 * on a cursor of their own (the MANAGER pool).
 *
 * Isolated behind this service so the assignment algorithm can be swapped
 * out or made configurable per-organization without touching the ingestion
 * controllers/services that call it.
 */
@Injectable()
export class LeadAllocationService {
  private readonly logger = new Logger(LeadAllocationService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Picks the next assignee for a newly created lead using round-robin.
   *
   * @param organizationId The lead's organization.
   * @param projectId The lead's resolved project, if any. Only used when the
   *   organization is in PROJECT_WISE mode; ignored (org-wide pool) otherwise.
   * @returns The chosen user's id, or null if there are no eligible active
   *   PRESALES team members (the lead is left in NEW status for manual
   *   assignment).
   */
  async selectAssignee(organizationId: string, projectId?: string | null): Promise<string | null> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { leadAllocationMode: true, autoAllocationEnabled: true },
    });

    if (organization && !organization.autoAllocationEnabled) {
      this.logger.log(`AutoPilot is off for org ${organizationId}; leaving lead unassigned for manual allocation`);
      return null;
    }

    const wantsProjectPool =
      organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE && !!projectId;

    let eligibleUserIds: string[] = [];
    let scopeProjectId: string | null = null;

    if (wantsProjectPool) {
      eligibleUserIds = await this.getProjectPresalesPool(organizationId, projectId!);
      if (eligibleUserIds.length > 0) {
        scopeProjectId = projectId!;
      }
    }

    // Org-wide fallback: mode is ORG_WIDE, no project was resolved for this
    // lead, or the resolved project has nobody assigned to it yet.
    if (eligibleUserIds.length === 0) {
      eligibleUserIds = await this.getOrgWidePool(organizationId);
      scopeProjectId = null;
    }

    if (eligibleUserIds.length === 0) {
      this.logger.warn(`No eligible active PRESALES team members to auto-assign lead in org ${organizationId}`);
      return null;
    }

    const unavailableUserIds = await this.getUnavailableUserIds(eligibleUserIds);

    const assigneeId = await this.rotateAndPersist(
      organizationId,
      scopeProjectId,
      LeadAllocationPool.PRESALES,
      eligibleUserIds,
      unavailableUserIds,
    );

    if (!assigneeId) {
      this.logger.warn(
        `All ${eligibleUserIds.length} eligible PRESALES team member(s) are absent/on leave today in org ${organizationId}; leaving lead unassigned`,
      );
    }

    return assigneeId;
  }

  /**
   * Picks the Manager a WhatsApp or portal/ad-platform lead goes to, and
   * reports where it looked. Follows the AutoPilot switch like every other
   * channel, and skips anyone absent or on leave today.
   *
   * With a `projectId`, when project-wise routing is on for the lead's
   * channel, the lead rotates among the Managers assigned to that project —
   * on a cursor of that project's own, shared by both channels — and never
   * leaves them: if they're all away today the lead is left unassigned. A
   * project with no Managers yet falls back to the org-wide rotation.
   * Without a project, or with the channel's switch off, it's the org-wide
   * rotation straight away.
   *
   * The two channels have their own switches: leadAllocationMode for
   * WhatsApp leads, projectWisePlatformLeads for portal/ad-platform leads.
   */
  async allocateToManager(
    organizationId: string,
    projectId: string | null,
    channel: LeadIntakeChannel,
  ): Promise<ManagerAllocation> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { leadAllocationMode: true, autoAllocationEnabled: true, projectWisePlatformLeads: true },
    });

    if (organization && !organization.autoAllocationEnabled) {
      this.logger.log(`AutoPilot is off for org ${organizationId}; leaving lead unassigned for manual allocation`);
      return { assigneeId: null, outcome: 'AUTOPILOT_OFF' };
    }

    const projectWise =
      channel === LeadIntakeChannel.PLATFORM
        ? !!organization?.projectWisePlatformLeads
        : organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE;
    const wantsProjectTeam = projectWise && !!projectId;

    if (wantsProjectTeam) {
      const projectManagerIds = await this.getProjectManagerPool(organizationId, projectId!);
      if (projectManagerIds.length > 0) {
        const assigneeId = await this.rotateAndPersist(
          organizationId,
          projectId!,
          LeadAllocationPool.MANAGER,
          projectManagerIds,
          await this.getUnavailableUserIds(projectManagerIds),
        );
        if (!assigneeId) {
          this.logger.warn(
            `All ${projectManagerIds.length} Manager(s) on project ${projectId} are absent/on leave today; leaving lead unassigned`,
          );
        }
        return { assigneeId, outcome: assigneeId ? 'PROJECT_TEAM' : 'PROJECT_TEAM_UNAVAILABLE' };
      }
    }

    const outcome: ManagerAllocationOutcome = wantsProjectTeam ? 'NO_PROJECT_TEAM' : 'ORG_WIDE';

    const managerIds = await this.getOrgWidePool(organizationId, LeadAllocationPool.MANAGER);
    if (managerIds.length === 0) {
      this.logger.warn(`No active Managers to hand a lead to in org ${organizationId}`);
      return { assigneeId: null, outcome };
    }

    const unavailableUserIds = await this.getUnavailableUserIds(managerIds);
    const assigneeId = await this.rotateAndPersist(
      organizationId,
      null,
      LeadAllocationPool.MANAGER,
      managerIds,
      unavailableUserIds,
    );

    if (!assigneeId) {
      this.logger.warn(
        `All ${managerIds.length} Manager(s) are absent/on leave today in org ${organizationId}; leaving lead unassigned`,
      );
    }

    return { assigneeId, outcome };
  }

  /** Whether the organization routes leads to each project's own team (PROJECT_WISE) rather than across everyone. */
  async routesByProject(organizationId: string): Promise<boolean> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { leadAllocationMode: true },
    });
    return organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE;
  }

  /** New-lead allocation for a lead's channel: a Manager for hot platform leads and WhatsApp leads, Presales otherwise. */
  async selectAssigneeForChannel(
    organizationId: string,
    channel: LeadIntakeChannel | null | undefined,
    projectId?: string | null,
  ): Promise<string | null> {
    if (allocationPoolFor(channel) !== LeadAllocationPool.MANAGER) {
      return this.selectAssignee(organizationId, projectId);
    }
    return (await this.allocateToManager(organizationId, projectId ?? null, channel as LeadIntakeChannel)).assigneeId;
  }

  /**
   * Builds the splitter for one Excel upload. Anyone absent or on leave
   * today is left out, and a team with no one available sits this upload
   * out. Project-wise mode and AutoPilot don't apply — the uploader asked
   * for these leads to be shared.
   *
   * Teams — and members within a team — that have received the fewest
   * uploaded leads so far go first, so shares stay even across uploads too,
   * not just within one file.
   *
   * @param managers The Managers the uploader picked: each gets an equal
   *   share, kept to themselves or (`withTeams`) rotated across themselves
   *   and their active presales. Omitted when the sheet goes to everyone —
   *   then the teams are every Manager's active presales.
   */
  async createTeamSplitter(organizationId: string, managers?: UploadManagerPick): Promise<TeamSplitter> {
    const people = await this.prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        isDeleted: false,
        OR: !managers
          ? [{ role: UserRole.PRESALES }]
          : [
              { role: UserRole.MANAGER, id: { in: managers.ids } },
              ...(managers.withTeams ? [{ role: UserRole.PRESALES, managerId: { in: managers.ids } }] : []),
            ],
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        role: true,
        managerId: true,
        manager: { select: { firstName: true, lastName: true } },
      },
      orderBy: { id: 'asc' },
    });

    const unavailable = await this.getUnavailableUserIds(people.map((p) => p.id));
    const available = people.filter((p) => !unavailable.has(p.id));
    if (available.length === 0) return new TeamSplitter([]);

    const uploadedSoFar = await this.prisma.lead.groupBy({
      by: ['assignedToId'],
      where: {
        organizationId,
        intakeChannel: LeadIntakeChannel.BULK_UPLOAD,
        assignedToId: { in: available.map((p) => p.id) },
      },
      _count: { _all: true },
    });
    const countByUser = new Map(uploadedSoFar.map((c) => [c.assignedToId as string, c._count._all]));
    const countOf = (id: string) => countByUser.get(id) ?? 0;

    // A picked Manager belongs to their own team. Presales without a manager
    // still get leads, as a team of their own.
    const teamsByManager = new Map<string | null, TeamSplitTeam>();
    for (const p of available) {
      const name = `${p.firstName} ${p.lastName}`;
      const isManager = p.role === UserRole.MANAGER;
      const managerId = isManager ? p.id : p.managerId;
      let team = teamsByManager.get(managerId);
      if (!team) {
        team = {
          managerId,
          managerName: isManager ? name : p.manager ? `${p.manager.firstName} ${p.manager.lastName}` : null,
          members: [],
        };
        teamsByManager.set(managerId, team);
      }
      team.members.push({ id: p.id, name });
    }

    const teams = [...teamsByManager.values()];
    const teamTotal = (t: TeamSplitTeam) => t.members.reduce((sum, m) => sum + countOf(m.id), 0);
    for (const team of teams) {
      team.members.sort((a, b) => countOf(a.id) - countOf(b.id) || a.id.localeCompare(b.id));
    }
    teams.sort((a, b) => teamTotal(a) - teamTotal(b) || (a.managerId ?? '').localeCompare(b.managerId ?? ''));

    return new TeamSplitter(teams);
  }

  /**
   * Picks who a LOST lead should be handed to instead — used by both the
   * manual "shuffle" action and (when an organization has auto-reallocation
   * enabled) the instant a lead is marked LOST.
   *
   * Deliberately a different strategy from `selectAssignee`'s round robin:
   * reassignment always excludes whoever just lost the lead, so a persisted
   * rotation cursor shared with new-lead allocation isn't a good fit (the
   * excluded user would distort everyone else's turn). Instead this picks
   * whoever in the eligible pool currently has the fewest open leads, which
   * both balances load and needs no extra state.
   *
   * A hot lead (MANAGER pool) only ever moves to a different Manager.
   *
   * @param teamManagerId When set (a Manager's own shuffle), only that
   *   Manager's direct reports are eligible — the lead never leaves the team.
   * @returns The chosen user's id, or null if no one else is eligible today.
   */
  async selectReassignee(
    organizationId: string,
    excludeUserId: string,
    projectId?: string | null,
    pool: LeadAllocationPool = LeadAllocationPool.PRESALES,
    teamManagerId?: string | null,
  ): Promise<string | null> {
    const teamMemberIds = teamManagerId
      ? new Set(
          (
            await this.prisma.user.findMany({
              where: { organizationId, managerId: teamManagerId },
              select: { id: true },
            })
          ).map((u) => u.id),
        )
      : null;
    const inScope = (ids: string[]) => (teamMemberIds ? ids.filter((id) => teamMemberIds.has(id)) : ids);

    let eligibleUserIds: string[] = [];

    if (pool === LeadAllocationPool.PRESALES) {
      const organization = await this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { leadAllocationMode: true },
      });
      if (organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE && projectId) {
        eligibleUserIds = inScope(await this.getProjectPresalesPool(organizationId, projectId));
      }
    }
    if (eligibleUserIds.length === 0) {
      eligibleUserIds = inScope(await this.getOrgWidePool(organizationId, pool));
    }
    eligibleUserIds = eligibleUserIds.filter((id) => id !== excludeUserId);

    if (eligibleUserIds.length === 0) {
      this.logger.warn(
        `No other eligible ${POOL_ROLE[pool]} to reassign a lost lead to in ${
          teamManagerId ? `manager ${teamManagerId}'s team` : `org ${organizationId}`
        }`,
      );
      return null;
    }

    const unavailableUserIds = await this.getUnavailableUserIds(eligibleUserIds);
    const candidates = eligibleUserIds.filter((id) => !unavailableUserIds.has(id));
    if (candidates.length === 0) {
      return null;
    }

    const openLeadCounts = await this.prisma.lead.groupBy({
      by: ['assignedToId'],
      where: {
        organizationId,
        assignedToId: { in: candidates },
        status: { in: [LeadStatus.NEW, LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS] },
      },
      _count: { _all: true },
    });
    const countByUserId = new Map(openLeadCounts.map((c) => [c.assignedToId as string, c._count._all]));

    return candidates.reduce((least, id) => {
      const count = countByUserId.get(id) ?? 0;
      const leastCount = countByUserId.get(least) ?? 0;
      return count < leastCount ? id : least;
    });
  }

  /**
   * Users who are absent or on approved leave today should not receive new
   * leads. A user with no attendance row yet today is NOT considered
   * unavailable (the day is still in progress; they haven't had a chance to
   * check in) — only an explicit ABSENT/ON_LEAVE record or an approved leave
   * covering today counts.
   */
  private async getUnavailableUserIds(userIds: string[]): Promise<Set<string>> {
    const today = startOfDay();

    const [absentOrOnLeaveToday, onApprovedLeave] = await Promise.all([
      this.prisma.attendance.findMany({
        where: {
          userId: { in: userIds },
          date: today,
          status: { in: [AttendanceStatus.ABSENT, AttendanceStatus.ON_LEAVE] },
        },
        select: { userId: true },
      }),
      this.prisma.leaveRequest.findMany({
        where: {
          userId: { in: userIds },
          status: LeaveStatus.APPROVED,
          startDate: { lte: today },
          endDate: { gte: today },
        },
        select: { userId: true },
      }),
    ]);

    return new Set([...absentOrOnLeaveToday.map((a) => a.userId), ...onApprovedLeave.map((l) => l.userId)]);
  }

  private async getOrgWidePool(
    organizationId: string,
    pool: LeadAllocationPool = LeadAllocationPool.PRESALES,
  ): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        isDeleted: false,
        role: POOL_ROLE[pool],
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return users.map((u: { id: string }) => u.id);
  }

  private async getProjectPresalesPool(organizationId: string, projectId: string): Promise<string[]> {
    const assignments = await this.prisma.projectPresales.findMany({
      where: {
        projectId,
        presales: {
          organizationId,
          isActive: true,
          isDeleted: false,
          role: UserRole.PRESALES,
        },
      },
      select: { presalesId: true },
      orderBy: { presalesId: 'asc' },
    });
    return assignments.map((a: { presalesId: string }) => a.presalesId);
  }

  // The project_managers table also holds team members a Manager has
  // categorized under a project, hence the role filter.
  private async getProjectManagerPool(organizationId: string, projectId: string): Promise<string[]> {
    const assignments = await this.prisma.projectManager.findMany({
      where: {
        projectId,
        manager: {
          organizationId,
          isActive: true,
          isDeleted: false,
          role: UserRole.MANAGER,
        },
      },
      select: { managerId: true },
      orderBy: { managerId: 'asc' },
    });
    return assignments.map((a: { managerId: string }) => a.managerId);
  }

  /**
   * Advances the round-robin cursor for the given scope (organizationId +
   * projectId + pool, where a null projectId means "org-wide") and returns
   * the next user in line.
   *
   * Runs inside a transaction and takes a row lock (`SELECT ... FOR UPDATE`)
   * on the cursor row so concurrent allocations for the same scope (e.g. two
   * webhook leads landing at the same instant) serialize instead of racing
   * and handing the same "next" slot to two different leads.
   */
  private async rotateAndPersist(
    organizationId: string,
    projectId: string | null,
    pool: LeadAllocationPool,
    eligibleUserIds: string[],
    unavailableUserIds: Set<string>,
  ): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      let state = await tx.leadAllocationState.findFirst({
        where: { organizationId, projectId, pool },
      });

      if (!state) {
        // First lead ever for this scope: create the cursor row now. The
        // insert itself holds the row lock for the rest of this transaction.
        state = await tx.leadAllocationState.create({
          data: { organizationId, projectId, pool, lastAssignedUserId: null },
        });
      } else {
        await tx.$queryRaw`SELECT id FROM lead_allocation_states WHERE id = ${state.id} FOR UPDATE`;
        state = await tx.leadAllocationState.findUniqueOrThrow({ where: { id: state.id } });
      }

      const lastIndex = state.lastAssignedUserId ? eligibleUserIds.indexOf(state.lastAssignedUserId) : -1;

      // Walk forward through the full, stable ordering (not a filtered
      // array) so a person's position in the rotation never shifts just
      // because someone else happens to be absent today — that would cause
      // uneven turns over time. Skip anyone unavailable today; if everyone
      // is unavailable, leave the cursor untouched so rotation resumes from
      // the same point once someone is back, instead of skipping ahead.
      let nextUserId: string | null = null;
      for (let step = 1; step <= eligibleUserIds.length; step++) {
        const candidateId = eligibleUserIds[(lastIndex + step) % eligibleUserIds.length];
        if (!unavailableUserIds.has(candidateId)) {
          nextUserId = candidateId;
          break;
        }
      }

      if (!nextUserId) {
        return null;
      }

      await tx.leadAllocationState.update({
        where: { id: state.id },
        data: { lastAssignedUserId: nextUserId },
      });

      return nextUserId;
    });
  }
}
