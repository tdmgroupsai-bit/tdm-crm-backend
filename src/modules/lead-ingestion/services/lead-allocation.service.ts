import { Injectable, Logger } from '@nestjs/common';
import { AttendanceStatus, LeadAllocationMode, LeadStatus, LeaveStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

function startOfDay(input: Date = new Date()): Date {
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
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
 *
 * Isolated behind this service so the assignment algorithm can be swapped
 * out or made configurable per-organization without touching the ingestion
 * controllers/services that call it.
 */
@Injectable()
export class LeadAllocationService {
  private readonly logger = new Logger(LeadAllocationService.name);

  private readonly ELIGIBLE_ROLE: UserRole = UserRole.PRESALES;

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

    const assigneeId = await this.rotateAndPersist(organizationId, scopeProjectId, eligibleUserIds, unavailableUserIds);

    if (!assigneeId) {
      this.logger.warn(
        `All ${eligibleUserIds.length} eligible PRESALES team member(s) are absent/on leave today in org ${organizationId}; leaving lead unassigned`,
      );
    }

    return assigneeId;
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
   * @returns The chosen user's id, or null if no one else is eligible today.
   */
  async selectReassignee(organizationId: string, excludeUserId: string, projectId?: string | null): Promise<string | null> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { leadAllocationMode: true },
    });

    const wantsProjectPool = organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE && !!projectId;

    let eligibleUserIds: string[] = wantsProjectPool ? await this.getProjectPresalesPool(organizationId, projectId!) : [];
    if (eligibleUserIds.length === 0) {
      eligibleUserIds = await this.getOrgWidePool(organizationId);
    }
    eligibleUserIds = eligibleUserIds.filter((id) => id !== excludeUserId);

    if (eligibleUserIds.length === 0) {
      this.logger.warn(`No other eligible PRESALES team member to reassign a lost lead to in org ${organizationId}`);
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

  private async getOrgWidePool(organizationId: string): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        isDeleted: false,
        role: this.ELIGIBLE_ROLE,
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
          role: this.ELIGIBLE_ROLE,
        },
      },
      select: { presalesId: true },
      orderBy: { presalesId: 'asc' },
    });
    return assignments.map((a: { presalesId: string }) => a.presalesId);
  }

  /**
   * Advances the round-robin cursor for the given scope (organizationId +
   * projectId, where a null projectId means "org-wide") and returns the
   * next user in line.
   *
   * Runs inside a transaction and takes a row lock (`SELECT ... FOR UPDATE`)
   * on the cursor row so concurrent allocations for the same scope (e.g. two
   * webhook leads landing at the same instant) serialize instead of racing
   * and handing the same "next" slot to two different leads.
   */
  private async rotateAndPersist(
    organizationId: string,
    projectId: string | null,
    eligibleUserIds: string[],
    unavailableUserIds: Set<string>,
  ): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      let state = await tx.leadAllocationState.findFirst({
        where: { organizationId, projectId },
      });

      if (!state) {
        // First lead ever for this scope: create the cursor row now. The
        // insert itself holds the row lock for the rest of this transaction.
        state = await tx.leadAllocationState.create({
          data: { organizationId, projectId, lastAssignedUserId: null },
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
