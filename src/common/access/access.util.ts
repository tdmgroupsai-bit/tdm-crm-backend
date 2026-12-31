import { UserRole } from '@prisma/client';
import type { AuthenticatedUser } from '../decorators/current-user.decorator';
import { DEFAULT_DESIGNATIONS, Permission, PERMISSIONS } from './designations';

/**
 * Permissions for an account that has no designation yet (or an actor built
 * in code without an access profile): the closest designation's defaults.
 */
export function legacyPermissions(role: UserRole): Permission[] {
  if (role === UserRole.SUPER_ADMIN || role === UserRole.ADMIN) return [...PERMISSIONS];
  if (role === UserRole.MANAGER) return DEFAULT_DESIGNATIONS.find((d) => d.code === 'SSH')!.permissions;
  return [];
}

export function hasPermission(actor: AuthenticatedUser, permission: Permission): boolean {
  if (actor.access) return actor.access.permissions.includes(permission);
  return legacyPermissions(actor.role).includes(permission);
}

/** Acts on the whole organization (MD, system admin, Super Admin). */
export function isOrgWide(actor: AuthenticatedUser): boolean {
  if (actor.access) return actor.access.orgWide;
  return actor.role === UserRole.SUPER_ADMIN || actor.role === UserRole.ADMIN;
}

/** The actor and everyone below them. Only meaningful when not org-wide. */
export function teamUserIds(actor: AuthenticatedUser): string[] {
  return actor.access?.teamUserIds ?? [actor.userId];
}

/** Whether the user is the actor or below them (always true for org-wide actors). */
export function isInActorTeam(actor: AuthenticatedUser, userId: string | null | undefined): boolean {
  if (isOrgWide(actor)) return true;
  if (!userId) return false;
  return teamUserIds(actor).includes(userId);
}

/** Whether the user is strictly below the actor (never the actor themself). */
export function isBelowActor(actor: AuthenticatedUser, userId: string): boolean {
  if (userId === actor.userId) return false;
  return isInActorTeam(actor, userId);
}

/**
 * A Prisma filter on a user-id column limiting it to the actor's team, or
 * `undefined` (no filter) for org-wide actors.
 */
export function teamUserIdFilter(actor: AuthenticatedUser): { in: string[] } | undefined {
  return isOrgWide(actor) ? undefined : { in: teamUserIds(actor) };
}
