import { Prisma, UserRole } from '@prisma/client';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { isInActorTeam, isOrgWide } from '../../../common/access/access.util';
import { DesignationCode } from '../../../common/access/designations';

/** Accounts from before designations that took leads: they stay in the rotation until they get one. */
export const LEGACY_RECEIVER_ROLES: UserRole[] = [UserRole.PRESALES, UserRole.AGENT, UserRole.MANAGER];

/**
 * Who takes leads in the round robin: active people whose designation
 * receives leads (SRM, RM, SSE and SE by default), plus designation-less
 * Presales, Agents and Managers. Combine with other filters under `AND` —
 * this sets `OR`.
 */
export const LEAD_RECEIVER_WHERE: Prisma.UserWhereInput = {
  isActive: true,
  isDeleted: false,
  OR: [{ designation: { receivesLeads: true } }, { designationId: null, role: { in: LEGACY_RECEIVER_ROLES } }],
};

/** The people who act on the whole organization: the MD, system admins and (legacy) Admins. */
export const ORG_WIDE_PEOPLE: Prisma.UserWhereInput[] = [
  { role: UserRole.ADMIN },
  { isSystemAdmin: true },
  { designation: { code: DesignationCode.MD } },
];

export function isOrgWidePerson(user: {
  role: UserRole;
  isSystemAdmin: boolean;
  designation?: { code: string } | null;
}): boolean {
  return user.role === UserRole.ADMIN || user.isSystemAdmin || user.designation?.code === DesignationCode.MD;
}

/**
 * Whether the user is the actor or someone in their team — anyone, for an
 * org-wide actor. An actor built without an access profile (tests, jobs)
 * gets the legacy one-level team: themselves and their direct reports.
 */
export function isTeamMember(actor: AuthenticatedUser, user: { id: string; managerId?: string | null }): boolean {
  if (actor.access || isOrgWide(actor)) return isInActorTeam(actor, user.id);
  return user.id === actor.userId || (!!user.managerId && user.managerId === actor.userId);
}

/** The actor's team as a filter on users: no filter for org-wide actors. */
export function actorTeamUserWhere(actor: AuthenticatedUser): Prisma.UserWhereInput {
  if (isOrgWide(actor)) return {};
  if (actor.access) return { id: { in: actor.access.teamUserIds } };
  return { OR: [{ id: actor.userId }, { managerId: actor.userId }] };
}

/** How the actor is named in messages: their designation, or the legacy role. */
export function actorTitle(actor: AuthenticatedUser): string {
  if (actor.access?.designationName) return actor.access.designationName;
  return actor.role === UserRole.MANAGER ? 'Manager' : 'Admin';
}
