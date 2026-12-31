import { Injectable, Logger } from '@nestjs/common';
import {
  AttendanceStatus,
  LeadAllocationMode,
  LeadAllocationPool,
  LeadIntakeChannel,
  LeadStatus,
  LeaveStatus,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LEAD_RECEIVER_WHERE } from '../utils/lead-team.util';

function startOfDay(input: Date = new Date()): Date {
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Every channel rotates through the same people (see LEAD_RECEIVER_WHERE), on
 * one cursor per scope — the organization, or one project in project-wise
 * mode. The pool enum's MANAGER value is from when hot leads had a rotation
 * of their own; it's no longer used.
 */
const ROTATION_POOL = LeadAllocationPool.PRESALES;

/**
 * Where an allocation looked, so the caller can tell the org-wide people what
 * to fix. `assigneeId` says whether anyone was actually picked.
 *  PROJECT_TEAM              someone on the project's team who receives leads
 *  PROJECT_TEAM_UNAVAILABLE  the project has a team, but everyone on it is
 *                            absent or on leave today — the lead stays
 *                            unassigned rather than leaving the project
 *  NO_PROJECT_TEAM           nobody on the project receives leads yet —
 *                            rotated across the whole organization instead
 *  ORG_WIDE                  no project involved, or project-wise routing is
 *                            off for the lead's channel
 *  AUTOPILOT_OFF             auto-allocation is switched off
 */
export type AllocationOutcome = 'PROJECT_TEAM' | 'PROJECT_TEAM_UNAVAILABLE' | 'NO_PROJECT_TEAM' | 'ORG_WIDE' | 'AUTOPILOT_OFF';

export interface LeadAllocation {
  assigneeId: string | null;
  outcome: AllocationOutcome;
}

/** @deprecated Kept for callers from before the single pool — same as AllocationOutcome. */
export type ManagerAllocationOutcome = AllocationOutcome;
/** @deprecated Kept for callers from before the single pool — same as LeadAllocation. */
export type ManagerAllocation = LeadAllocation;

/**
 * What the org-wide people have to sort out when a project lead couldn't
 * simply go to its project's team — added to their "new lead" notification.
 * Null when there's nothing to do.
 */
export function projectTeamActionNeeded({ assigneeId, outcome }: LeadAllocation, projectName: string): string | null {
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

export interface TeamSplitTeam {
  managerId: string | null;
  managerName: string | null;
  members: { id: string; name: string }[];
}

/** Who one uploaded lead goes to, and the team that puts them in (their manager's, or the picked person's). */
export interface UploadAssignee {
  userId: string;
  name: string;
  team: TeamSplitTeam;
}

/** Hands out the assignees for one Excel upload, lead by lead. */
export interface UploadSplitter {
  next(): UploadAssignee | null;
}

/** The people an Excel upload was shared with, and whether each one's part is spread across their team too. */
export interface UploadManagerPick {
  ids: string[];
  withTeams: boolean;
}

/**
 * Hands out assignees for one Excel upload: every team gets an equal share
 * of the leads whatever its size, and within a team the leads rotate across
 * its members — see createTeamSplitter for what a team is.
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

const fullName = (u: { firstName: string; lastName: string }) => `${u.firstName} ${u.lastName}`;

/**
 * Handles automatic assignment of newly created/ingested leads.
 *
 * Strategy is a persisted-cursor round robin: for a given rotation scope
 * (an organization, or a single project when the org routes project-wise) we
 * remember the last user a lead was handed to in `LeadAllocationState`, and
 * the next lead goes to whoever is next after them in a fixed, deterministic
 * ordering of the people who receive leads. Every channel — manual, portal,
 * ad platform, WhatsApp, Excel fallback — uses the same pool, so everyone
 * gets an equal share over time regardless of how fast they close leads.
 *
 * Isolated behind this service so the assignment algorithm can be swapped
 * out (e.g. region pools) without touching the ingestion services that call it.
 */
@Injectable()
export class LeadAllocationService {
  private readonly logger = new Logger(LeadAllocationService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Picks who a new lead goes to, and reports where it looked. Follows the
   * AutoPilot switch and skips anyone absent or on leave today.
   *
   * With a `projectId`, when project-wise routing is on for the lead's
   * channel, the lead rotates among the project's team (its Managers and
   * presales, as listed on the project) who receive leads — on a cursor of
   * that project's own — and never leaves them: if they're all away today the
   * lead is left unassigned. A project with nobody who receives leads falls
   * back to the organization's rotation. Without a project, or with the
   * channel's switch off, it's the organization's rotation straight away.
   *
   * Portal/ad-platform leads follow projectWisePlatformLeads; every other
   * channel follows leadAllocationMode.
   */
  async allocate(
    organizationId: string,
    projectId: string | null,
    channel: LeadIntakeChannel | null | undefined,
  ): Promise<LeadAllocation> {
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
      const projectTeam = await this.getProjectPool(organizationId, projectId!);
      if (projectTeam.length > 0) {
        const assigneeId = await this.rotateAndPersist(
          organizationId,
          projectId!,
          ROTATION_POOL,
          projectTeam,
          await this.getUnavailableUserIds(projectTeam),
        );
        if (!assigneeId) {
          this.logger.warn(
            `All ${projectTeam.length} lead receiver(s) on project ${projectId} are absent/on leave today; leaving lead unassigned`,
          );
        }
        return { assigneeId, outcome: assigneeId ? 'PROJECT_TEAM' : 'PROJECT_TEAM_UNAVAILABLE' };
      }
    }

    const outcome: AllocationOutcome = wantsProjectTeam ? 'NO_PROJECT_TEAM' : 'ORG_WIDE';

    const pool = await this.getReceiverPool(organizationId);
    if (pool.length === 0) {
      this.logger.warn(`Nobody receives leads in org ${organizationId}; leaving lead unassigned`);
      return { assigneeId: null, outcome };
    }

    const assigneeId = await this.rotateAndPersist(
      organizationId,
      null,
      ROTATION_POOL,
      pool,
      await this.getUnavailableUserIds(pool),
    );
    if (!assigneeId) {
      this.logger.warn(`All ${pool.length} lead receiver(s) are absent/on leave today in org ${organizationId}; leaving lead unassigned`);
    }
    return { assigneeId, outcome };
  }

  /** @deprecated Every channel now shares one pool — use `allocate`. Kept for callers outside this module. */
  allocateToManager(organizationId: string, projectId: string | null, channel: LeadIntakeChannel): Promise<LeadAllocation> {
    return this.allocate(organizationId, projectId, channel);
  }

  /** The next assignee for a lead keyed in by hand, or null to leave it unassigned. */
  async selectAssignee(organizationId: string, projectId?: string | null): Promise<string | null> {
    return (await this.allocate(organizationId, projectId ?? null, LeadIntakeChannel.MANUAL)).assigneeId;
  }

  /** The next assignee for a lead from `channel`, or null to leave it unassigned. */
  async selectAssigneeForChannel(
    organizationId: string,
    channel: LeadIntakeChannel | null | undefined,
    projectId?: string | null,
  ): Promise<string | null> {
    return (await this.allocate(organizationId, projectId ?? null, channel)).assigneeId;
  }

  /** Whether the organization routes leads to each project's own team (PROJECT_WISE) rather than across everyone. */
  async routesByProject(organizationId: string): Promise<boolean> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { leadAllocationMode: true },
    });
    return organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE;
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
   * @param managers The people the uploader picked: each gets an equal
   *   share, kept to themselves or (`withTeams`) rotated across the people
   *   in their team who receive leads (themselves alone when nobody in it
   *   does). Omitted when the sheet goes to everyone — then it rotates
   *   evenly across every lead receiver, one at a time.
   * @param withinUserId When the sheet goes to everyone: limits "everyone"
   *   to this person's team (the uploader's, when they aren't org-wide).
   */
  async createTeamSplitter(
    organizationId: string,
    managers?: UploadManagerPick,
    withinUserId?: string | null,
  ): Promise<TeamSplitter> {
    const teams = managers
      ? await this.pickedTeams(organizationId, managers)
      : await this.receiverTeams(organizationId, withinUserId ?? null);

    const unavailable = await this.getUnavailableUserIds(teams.flatMap((t) => t.members.map((m) => m.id)));
    const available = teams
      .map((t) => ({ ...t, members: t.members.filter((m) => !unavailable.has(m.id)) }))
      .filter((t) => t.members.length > 0);
    if (available.length === 0) return new TeamSplitter([]);

    const uploadedSoFar = await this.prisma.lead.groupBy({
      by: ['assignedToId'],
      where: {
        organizationId,
        intakeChannel: LeadIntakeChannel.BULK_UPLOAD,
        assignedToId: { in: available.flatMap((t) => t.members.map((m) => m.id)) },
      },
      _count: { _all: true },
    });
    const countByUser = new Map(uploadedSoFar.map((c) => [c.assignedToId as string, c._count._all]));
    const countOf = (id: string) => countByUser.get(id) ?? 0;

    const teamTotal = (t: TeamSplitTeam) => t.members.reduce((sum, m) => sum + countOf(m.id), 0);
    // Picked people's teams in the order of who was picked; everyone's
    // one-person turns in the order of the people themselves.
    const tieBreak = (t: TeamSplitTeam) => (managers ? t.managerId ?? '' : t.members[0].id);
    for (const team of available) {
      team.members.sort((a, b) => countOf(a.id) - countOf(b.id) || a.id.localeCompare(b.id));
    }
    available.sort((a, b) => teamTotal(a) - teamTotal(b) || tieBreak(a).localeCompare(tieBreak(b)));

    return new TeamSplitter(available);
  }

  /**
   * Every lead receiver (in `withinUserId`'s team, when given) as a team of
   * one, named by their own manager — so the sheet rotates evenly person by
   * person, and each manager still hears what went to their people.
   */
  private async receiverTeams(organizationId: string, withinUserId: string | null): Promise<TeamSplitTeam[]> {
    const within = withinUserId ? await this.subtreeIds(withinUserId) : null;
    const people = await this.prisma.user.findMany({
      where: { AND: [LEAD_RECEIVER_WHERE, { organizationId }, ...(within ? [{ id: { in: [...within] } }] : [])] },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        managerId: true,
        manager: { select: { firstName: true, lastName: true } },
      },
      orderBy: { id: 'asc' },
    });
    return people.map((p) => ({
      managerId: p.managerId,
      managerName: p.manager ? fullName(p.manager) : null,
      members: [{ id: p.id, name: fullName(p) }],
    }));
  }

  /**
   * One team per picked person. With `withTeams`, the lead receivers in
   * their part of the tree — someone below two picked people belongs to the
   * nearer one — or the picked person alone when nobody there receives leads.
   */
  private async pickedTeams(organizationId: string, { ids, withTeams }: UploadManagerPick): Promise<TeamSplitTeam[]> {
    const picked = await this.prisma.user.findMany({
      where: { id: { in: ids }, organizationId, isActive: true, isDeleted: false },
      select: { id: true, firstName: true, lastName: true },
      orderBy: { id: 'asc' },
    });
    const teams = new Map<string, TeamSplitTeam>(
      picked.map((p) => [p.id, { managerId: p.id, managerName: fullName(p), members: [] }]),
    );

    if (withTeams && picked.length > 0) {
      const links = await this.prisma.userHierarchy.findMany({
        where: { ancestorId: { in: picked.map((p) => p.id) } },
        select: { ancestorId: true, descendantId: true, depth: true },
      });
      const nearest = new Map<string, { ancestorId: string; depth: number }>();
      for (const p of picked) nearest.set(p.id, { ancestorId: p.id, depth: 0 });
      for (const link of links) {
        const current = nearest.get(link.descendantId);
        if (!current || link.depth < current.depth) nearest.set(link.descendantId, link);
      }

      const receivers = await this.prisma.user.findMany({
        where: { AND: [LEAD_RECEIVER_WHERE, { organizationId, id: { in: [...nearest.keys()] } }] },
        select: { id: true, firstName: true, lastName: true },
        orderBy: { id: 'asc' },
      });
      for (const r of receivers) {
        teams.get(nearest.get(r.id)!.ancestorId)!.members.push({ id: r.id, name: fullName(r) });
      }
    }

    for (const p of picked) {
      const team = teams.get(p.id)!;
      if (team.members.length === 0) team.members.push({ id: p.id, name: fullName(p) });
    }
    return [...teams.values()];
  }

  /**
   * Picks who a LOST lead should be handed to instead — used by both the
   * manual "shuffle" action and (when an organization has auto-reallocation
   * enabled) the instant a lead is marked LOST.
   *
   * Deliberately a different strategy from `allocate`'s round robin:
   * reassignment always excludes whoever just lost the lead, so a persisted
   * rotation cursor shared with new-lead allocation isn't a good fit (the
   * excluded user would distort everyone else's turn). Instead this picks
   * whoever eligible currently has the fewest open leads, which both
   * balances load and needs no extra state.
   *
   * Looks first at the previous holder's own team (everyone under their
   * manager) — on the lead's project team first when the org routes
   * project-wise — then at every lead receiver.
   *
   * @param withinUserIds When set (a shuffle by someone who isn't org-wide),
   *   only these people are eligible — the lead never leaves their team.
   * @returns The chosen user's id, or null if no one else is eligible today.
   */
  async selectReassignee(
    organizationId: string,
    excludeUserId: string,
    projectId?: string | null,
    withinUserIds?: string[] | null,
  ): Promise<string | null> {
    const limit = withinUserIds ? new Set(withinUserIds) : null;
    const pool = (await this.getReceiverPool(organizationId)).filter(
      (id) => id !== excludeUserId && (!limit || limit.has(id)),
    );

    const holder = await this.prisma.user.findUnique({ where: { id: excludeUserId }, select: { managerId: true } });
    const holderTeam = holder?.managerId ? await this.subtreeIds(holder.managerId) : new Set<string>();
    const projectTeam =
      projectId && (await this.routesByProject(organizationId))
        ? new Set(await this.getProjectPool(organizationId, projectId))
        : null;

    const sameTeam = pool.filter((id) => holderTeam.has(id));
    const tiers = projectTeam
      ? [sameTeam.filter((id) => projectTeam.has(id)), sameTeam, pool.filter((id) => projectTeam.has(id)), pool]
      : [sameTeam, pool];

    const unavailable = await this.getUnavailableUserIds(pool);
    for (const tier of tiers) {
      const candidates = tier.filter((id) => !unavailable.has(id));
      if (candidates.length > 0) return this.fewestOpenLeads(organizationId, candidates);
    }

    this.logger.warn(
      `No other lead receiver available to reassign a lost lead to in ${limit ? 'the shuffling person’s team' : `org ${organizationId}`}`,
    );
    return null;
  }

  private async fewestOpenLeads(organizationId: string, candidates: string[]): Promise<string> {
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

  /** The person and everyone below them in the reporting tree. */
  private async subtreeIds(userId: string): Promise<Set<string>> {
    const rows = await this.prisma.userHierarchy.findMany({ where: { ancestorId: userId }, select: { descendantId: true } });
    return new Set([userId, ...rows.map((r) => r.descendantId)]);
  }

  /**
   * Users who are absent or on approved leave today should not receive new
   * leads. A user with no attendance row yet today is NOT considered
   * unavailable (the day is still in progress; they haven't had a chance to
   * check in) — only an explicit ABSENT/ON_LEAVE record or an approved leave
   * covering today counts.
   */
  private async getUnavailableUserIds(userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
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

  /** Everyone in the organization who receives leads, in a fixed order. */
  private async getReceiverPool(organizationId: string): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: { AND: [LEAD_RECEIVER_WHERE, { organizationId }] },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return users.map((u) => u.id);
  }

  /**
   * The project's team who receive leads: the people listed on it as its
   * Managers (that table also holds team members a Manager categorized under
   * the project) or its presales, in a fixed order.
   */
  private async getProjectPool(organizationId: string, projectId: string): Promise<string[]> {
    const receiver = { AND: [LEAD_RECEIVER_WHERE, { organizationId }] };
    const [managers, presales] = await Promise.all([
      this.prisma.projectManager.findMany({ where: { projectId, manager: receiver }, select: { managerId: true } }),
      this.prisma.projectPresales.findMany({ where: { projectId, presales: receiver }, select: { presalesId: true } }),
    ]);
    return [...new Set([...managers.map((m) => m.managerId), ...presales.map((p) => p.presalesId)])].sort();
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
