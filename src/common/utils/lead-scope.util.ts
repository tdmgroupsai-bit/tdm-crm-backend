import { Prisma, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../decorators/current-user.decorator';

/** Roles that only ever see the leads assigned to them. */
export const INDIVIDUAL_CONTRIBUTOR_ROLES: UserRole[] = [UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES];

/**
 * A Manager's leads: those assigned to them, or to one of their direct
 * reports. Nothing else — not other Managers' teams, and not unassigned
 * leads (those are the Admin's to hand out).
 */
export function managerLeadScope(managerId: string): Prisma.LeadWhereInput {
  return { OR: [{ assignedToId: managerId }, { assignedTo: { managerId } }] };
}

/**
 * Which of the org's leads the actor may see: Admins/Super Admins see all of
 * them, Managers see their own and their team's, everyone else sees only
 * their own. Combine with the `organizationId` filter — this doesn't set it.
 */
export function leadVisibilityWhere(actor: AuthenticatedUser): Prisma.LeadWhereInput {
  if (actor.role === UserRole.MANAGER) return managerLeadScope(actor.userId);
  if (INDIVIDUAL_CONTRIBUTOR_ROLES.includes(actor.role)) return { assignedToId: actor.userId };
  return {};
}

/**
 * Whether the actor can work on this lead (not just view it) — the same rule
 * as `leadVisibilityWhere`, checked on a lead already loaded.
 */
export function hasFullLeadAccess(
  actor: AuthenticatedUser,
  lead: { assignedToId: string | null; assignedTo?: { managerId: string | null } | null },
): boolean {
  if (actor.role === UserRole.MANAGER) {
    return lead.assignedToId === actor.userId || lead.assignedTo?.managerId === actor.userId;
  }
  if (INDIVIDUAL_CONTRIBUTOR_ROLES.includes(actor.role)) return lead.assignedToId === actor.userId;
  return true;
}

/** Leads the user handed to someone else (assigned or reassigned them). */
export function handedOverByWhere(userId: string): Prisma.LeadWhereInput {
  return { handovers: { some: { userId } } };
}

/**
 * Leads that list, as an extra project of interest, a project the user is on
 * the team of (one of its Managers or presales). Not the lead's main project.
 */
export function extraProjectTeamWhere(userId: string): Prisma.LeadWhereInput {
  return {
    interestedProjects: {
      some: {
        project: {
          OR: [{ managers: { some: { managerId: userId } } }, { presales: { some: { presalesId: userId } } }],
        },
      },
    },
  };
}

/**
 * Every lead the actor may open: the ones they work on (`leadVisibilityWhere`)
 * plus, view-only, the ones they handed over and the ones interested in a
 * project they're on the team of as an extra project.
 */
export function leadReadableWhere(actor: AuthenticatedUser): Prisma.LeadWhereInput {
  const own = leadVisibilityWhere(actor);
  if (Object.keys(own).length === 0) return {};
  return { OR: [own, handedOverByWhere(actor.userId), extraProjectTeamWhere(actor.userId)] };
}
