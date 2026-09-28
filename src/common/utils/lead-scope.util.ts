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
