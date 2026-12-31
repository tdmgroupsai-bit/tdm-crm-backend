import { SetMetadata } from '@nestjs/common';
import type { Permission } from './designations';

export const REQUIRED_PERMISSIONS_KEY = 'requiredPermissions';

/**
 * The signed-in person needs at least one of these permissions (checked by
 * JwtAuthGuard once it has loaded their access profile). Scope — own team or
 * whole organization — is then enforced by the service.
 */
export const RequirePermission = (...permissions: Permission[]) => SetMetadata(REQUIRED_PERMISSIONS_KEY, permissions);
