import { Prisma, UserRole } from '@prisma/client';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { isBelowActor, isOrgWide } from '../../../common/access/access.util';

/**
 * Whether the actor oversees this employee (sees their attendance, activity,
 * leave, targets): anyone strictly below them in the reporting tree, or
 * anyone at all for org-wide actors (MD, system admin). Never themself — the
 * caller handles "self" separately.
 *
 * Actors built without an access profile (tests, jobs) keep the old rule:
 * Admins oversee everyone, a Manager their direct reports.
 */
export function oversees(actor: AuthenticatedUser, employee: { id: string; managerId: string | null }): boolean {
  if (employee.id === actor.userId) return false;
  if (actor.access) return isOrgWide(actor) || isBelowActor(actor, employee.id);
  if (actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN) return true;
  return actor.role === UserRole.MANAGER && employee.managerId === actor.userId;
}

/**
 * Everyone strictly below the actor, at any depth — the "team" in team views
 * (attendance, activity, leave approvals, targets). Org-wide actors get the
 * whole organization except themself.
 */
export function teamMembersWhere(actor: AuthenticatedUser): Prisma.UserWhereInput {
  if (actor.access) {
    if (isOrgWide(actor)) return { id: { not: actor.userId } };
    return { id: { in: actor.access.teamUserIds.filter((id) => id !== actor.userId) } };
  }
  if (actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN) return { id: { not: actor.userId } };
  if (actor.role === UserRole.MANAGER) return { managerId: actor.userId };
  return { id: { in: [] } };
}

/**
 * The people who work in the sales hierarchy and so check in, log activity
 * and carry targets: everyone but Super Admins and the MD (or a legacy Admin
 * without a designation), who never check in themselves.
 */
export const HIERARCHY_MEMBERS_WHERE: Prisma.UserWhereInput = {
  NOT: [
    { role: UserRole.SUPER_ADMIN },
    { designation: { code: 'MD' } },
    { designationId: null, role: UserRole.ADMIN },
  ],
};

/** Select for people in team lists: who they are and their designation. */
export const TEAM_MEMBER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  role: true,
  managerId: true,
  designation: { select: { code: true, name: true, level: true } },
} satisfies Prisma.UserSelect;
