import { Prisma, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../decorators/current-user.decorator';

/** Roles that only ever see the leads assigned to them (legacy rule, for actors without an access profile). */
export const INDIVIDUAL_CONTRIBUTOR_ROLES: UserRole[] = [UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES];

/**
 * Legacy Manager scope: leads assigned to them or to one of their direct
 * reports. Only used for actors without an access profile; signed-in users
 * get `teamLeadWhere`, which covers their whole subtree.
 */
export function managerLeadScope(managerId: string): Prisma.LeadWhereInput {
  return { OR: [{ assignedToId: managerId }, { assignedTo: { managerId } }] };
}

/**
 * Leads held by anyone in the actor's team (the actor and everyone below
 * them, at any depth) — no filter for org-wide actors (MD, system admin).
 * Doesn't include leads the actor only collaborates on.
 */
export function teamLeadWhere(actor: AuthenticatedUser): Prisma.LeadWhereInput {
  if (actor.access) {
    return actor.access.orgWide ? {} : { assignedToId: { in: actor.access.teamUserIds } };
  }
  if (actor.role === UserRole.MANAGER) return managerLeadScope(actor.userId);
  if (INDIVIDUAL_CONTRIBUTOR_ROLES.includes(actor.role)) return { assignedToId: actor.userId };
  return {};
}

/**
 * Which of the org's leads the actor may see and work on: everything for
 * org-wide actors; otherwise the leads held by their team plus the leads they
 * were added to as a collaborator. Combine with the `organizationId` filter —
 * this doesn't set it.
 */
export function leadVisibilityWhere(actor: AuthenticatedUser): Prisma.LeadWhereInput {
  if (actor.access) {
    if (actor.access.orgWide) return {};
    return {
      OR: [{ assignedToId: { in: actor.access.teamUserIds } }, { collaborators: { some: { userId: actor.userId } } }],
    };
  }
  return teamLeadWhere(actor);
}

/**
 * Whether the actor can work on this lead (not just view it) — the same rule
 * as `leadVisibilityWhere`, checked on a lead already loaded. Pass the lead's
 * collaborators when they're loaded so collaborators count too.
 */
export function hasFullLeadAccess(
  actor: AuthenticatedUser,
  lead: {
    assignedToId: string | null;
    assignedTo?: { managerId: string | null } | null;
    collaborators?: { userId: string }[];
  },
): boolean {
  if (actor.access) {
    if (actor.access.orgWide) return true;
    if (lead.assignedToId && actor.access.teamUserIds.includes(lead.assignedToId)) return true;
    return !!lead.collaborators?.some((c) => c.userId === actor.userId);
  }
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
