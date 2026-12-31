import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { AccessProfile } from '../decorators/current-user.decorator';
import { Permission, PERMISSIONS } from './designations';
import { legacyPermissions } from './access.util';
import { HierarchyService } from './hierarchy.service';

/** How long a loaded profile is reused before it is read again. */
const CACHE_TTL_MS = 10_000;

export interface LoadedAccess {
  role: UserRole;
  organizationId: string;
  isActive: boolean;
  isDeleted: boolean;
  profile: AccessProfile;
}

/**
 * Loads what a person may see and do: designation, permissions, system-admin
 * flag and their team (subtree). Cached for a few seconds per user, and
 * dropped for the whole organization whenever its people or reporting lines
 * change (`invalidateOrganization`).
 */
@Injectable()
export class AccessService {
  private readonly cache = new Map<string, { at: number; value: LoadedAccess }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchy: HierarchyService,
  ) {}

  async load(userId: string): Promise<LoadedAccess | null> {
    const cached = this.cache.get(userId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        organizationId: true,
        isActive: true,
        isDeleted: true,
        isSystemAdmin: true,
        managerId: true,
        regionId: true,
        segmentId: true,
        designation: { select: { id: true, code: true, name: true, level: true, permissions: true } },
      },
    });
    if (!user) return null;

    const isSuperAdmin = user.role === UserRole.SUPER_ADMIN;
    const base: Permission[] = user.designation
      ? (user.designation.permissions.filter((p) => (PERMISSIONS as readonly string[]).includes(p)) as Permission[])
      : legacyPermissions(user.role);
    const permissions: Permission[] = user.isSystemAdmin || isSuperAdmin ? [...PERMISSIONS] : base;
    const orgWide = user.isSystemAdmin || isSuperAdmin || permissions.includes('scope.org');

    const profile: AccessProfile = {
      designationId: user.designation?.id ?? null,
      designationCode: user.designation?.code ?? null,
      designationName: user.designation?.name ?? null,
      level: user.designation?.level ?? null,
      permissions,
      isSystemAdmin: user.isSystemAdmin,
      orgWide,
      managerId: user.managerId,
      regionId: user.regionId,
      segmentId: user.segmentId,
      teamUserIds: isSuperAdmin ? [userId] : await this.hierarchy.subtreeIds(userId),
    };

    const value: LoadedAccess = {
      role: user.role,
      organizationId: user.organizationId,
      isActive: user.isActive,
      isDeleted: user.isDeleted,
      profile,
    };
    this.cache.set(userId, { at: Date.now(), value });
    return value;
  }

  /** Forget cached profiles for everyone in the organization (after people or reporting lines change). */
  invalidateOrganization(organizationId: string): void {
    for (const [userId, entry] of this.cache) {
      if (entry.value.organizationId === organizationId) this.cache.delete(userId);
    }
  }

  invalidateUser(userId: string): void {
    this.cache.delete(userId);
  }
}
