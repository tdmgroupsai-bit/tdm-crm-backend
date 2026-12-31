import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma, User, UserRole } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { isInActorTeam, isOrgWide, teamUserIds } from '../../../common/access/access.util';
import { seedDefaultDesignations } from '../../../common/access/designation-seed';

/**
 * The older account endpoints (/users, /managers, /manager/team-members)
 * still take a role. They are thin wrappers over the designation model now:
 * the role picks a default designation, the person goes into the reporting
 * tree under the caller (or a chosen person in the caller's team), and
 * `role` itself is derived from the designation (see `legacyRoleFor`).
 */
export const LEGACY_ROLE_DESIGNATION: Partial<Record<UserRole, 'SSH' | 'SE'>> = {
  [UserRole.MANAGER]: 'SSH',
  [UserRole.AGENT]: 'SE',
  [UserRole.PRESALES]: 'SE',
  [UserRole.POSTSALES]: 'SE',
};

type Db = PrismaService | Prisma.TransactionClient;

/** The org's designation for a legacy role (the 8 defaults are seeded if missing). */
export async function designationIdForLegacyRole(db: Db, organizationId: string, role: UserRole): Promise<string> {
  const code = LEGACY_ROLE_DESIGNATION[role];
  if (!code) {
    throw new BadRequestException(
      `Accounts with role ${role} can't be created here — Super Admins create system admins, and people are added with a designation`,
    );
  }
  await seedDefaultDesignations(db, organizationId);
  const designation = await db.designation.findUniqueOrThrow({
    where: { organizationId_code: { organizationId, code } },
    select: { id: true },
  });
  return designation.id;
}

/**
 * Who a new person reports to when the caller names nobody: the caller,
 * when they sit in the reporting tree; otherwise (a system admin without a
 * designation) the organization's MD.
 */
export async function defaultManagerId(db: Db, actor: AuthenticatedUser, requested?: string | null): Promise<string> {
  if (requested) return requested;
  if (actor.access?.designationId) return actor.userId;
  const md = await db.user.findFirst({
    where: { organizationId: actor.organizationId, isActive: true, isDeleted: false, designation: { code: 'MD' } },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!md) throw new BadRequestException('Choose who they report to (managerId)');
  return md.id;
}

/**
 * Filter for listing people through the old endpoints: everyone strictly
 * below the caller; the whole organization for the MD / a system admin.
 * Actors without an access profile keep the old rule (a Manager's direct
 * reports, everyone for Admins).
 */
export function legacyTeamWhere(actor: AuthenticatedUser): Prisma.UserWhereInput {
  if (actor.access) {
    if (isOrgWide(actor)) return {};
    return { id: { in: teamUserIds(actor).filter((id) => id !== actor.userId) } };
  }
  if (actor.role === UserRole.MANAGER) return { managerId: actor.userId };
  if (actor.role === UserRole.ADMIN || actor.role === UserRole.SUPER_ADMIN) return {};
  return { id: { in: [] } };
}

/**
 * Whether the caller may act on this person through the old endpoints:
 * strictly below them (anyone but themself for the MD / a system admin).
 */
export function canManageLegacy(actor: AuthenticatedUser, user: Pick<User, 'id' | 'managerId'>): boolean {
  if (user.id === actor.userId) return false;
  if (actor.access) return isOrgWide(actor) || isInActorTeam(actor, user.id);
  if (actor.role === UserRole.ADMIN || actor.role === UserRole.SUPER_ADMIN) return true;
  return actor.role === UserRole.MANAGER && user.managerId === actor.userId;
}

export function assertCanManageLegacy(actor: AuthenticatedUser, user: Pick<User, 'id' | 'managerId'>, what = 'this person'): void {
  if (user.id === actor.userId) throw new ForbiddenException('You cannot make this change to your own account');
  if (!canManageLegacy(actor, user)) throw new ForbiddenException(`You can only manage ${what} if they are in your team`);
}
