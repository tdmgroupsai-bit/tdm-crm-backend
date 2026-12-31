import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Permission } from '../access/designations';

/**
 * What the signed-in person may see and do, loaded from the database on every
 * request (so a promotion or team move applies without signing out).
 */
export interface AccessProfile {
  designationId: string | null;
  designationCode: string | null;
  designationName: string | null;
  /** 1 = most senior. Null for accounts without a designation (Super Admin). */
  level: number | null;
  /** Effective capabilities — a system admin has all of them. */
  permissions: Permission[];
  isSystemAdmin: boolean;
  /** Acts on the whole organization rather than their own subtree (MD, system admin, Super Admin). */
  orgWide: boolean;
  managerId: string | null;
  regionId: string | null;
  segmentId: string | null;
  /** The person and everyone below them in the reporting tree, at any depth. */
  teamUserIds: string[];
}

export interface AuthenticatedUser {
  userId: string;
  email: string;
  role: UserRole;
  organizationId: string;
  /** Set only when signed in with a personal access token (an app acting for the user). */
  tokenId?: string;
  /** That token's name, e.g. "Claude". */
  via?: string;
  /**
   * Set by JwtAuthGuard on every authenticated request. Absent only for
   * actors built in code (tests, background jobs) — helpers in
   * common/access/access.util.ts then fall back to the legacy role rules.
   */
  access?: AccessProfile;
}

export const CurrentUser = createParamDecorator(
  (data: keyof AuthenticatedUser | undefined, ctx: ExecutionContext): AuthenticatedUser | unknown => {
    const request = ctx.switchToHttp().getRequest();
    const user: AuthenticatedUser = request.user;
    return data ? user?.[data] : user;
  },
);
