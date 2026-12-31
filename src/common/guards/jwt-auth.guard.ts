import { ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { currentRequestContext } from '../auth/request-context';
import { SESSION_ONLY_KEY } from '../auth/session-only.decorator';
import { isPersonalAccessToken, PersonalAccessTokenService } from '../auth/personal-access-token.service';
import { AccessService } from '../access/access.service';
import { REQUIRED_PERMISSIONS_KEY } from '../access/require-permission.decorator';
import type { Permission } from '../access/designations';
import type { AuthenticatedUser } from '../decorators/current-user.decorator';

/**
 * Accepts a normal sign-in (JWT access token) or a personal access token
 * ("tdm_pat_…", used by apps acting for the user such as the AI connector).
 * Routes marked @SessionOnly() refuse personal access tokens.
 *
 * Once the token checks out, the person's access profile (designation,
 * permissions, team) is loaded from the database and attached as
 * `request.user.access`, and @RequirePermission() is enforced. The role is
 * refreshed from the database too, so a designation change applies at once.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(
    private readonly personalAccessTokens: PersonalAccessTokenService,
    private readonly reflector: Reflector,
    private readonly accessService: AccessService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers?.authorization ?? '')?.[1];
    if (!token || !isPersonalAccessToken(token)) {
      const ok = (await super.canActivate(context)) as boolean;
      if (ok) await this.attachAccess(context, request.user);
      return ok;
    }

    const user = await this.personalAccessTokens.authenticate(token);
    if (!user) {
      throw new UnauthorizedException('Invalid, expired or revoked access token');
    }
    if (this.reflector.getAllAndOverride<boolean>(SESSION_ONLY_KEY, [context.getHandler(), context.getClass()])) {
      throw new ForbiddenException('This needs a normal sign-in to the CRM; it is not available to connected apps.');
    }
    request.user = user;
    const requestContext = currentRequestContext();
    if (requestContext) {
      requestContext.via = user.via;
      requestContext.viaTokenId = user.tokenId;
    }
    await this.attachAccess(context, user);
    return true;
  }

  private async attachAccess(context: ExecutionContext, user: AuthenticatedUser): Promise<void> {
    const loaded = await this.accessService.load(user.userId);
    if (!loaded || loaded.isDeleted || !loaded.isActive) {
      throw new UnauthorizedException('This account is no longer active');
    }
    user.role = loaded.role;
    user.access = loaded.profile;

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(REQUIRED_PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (required?.length && !required.some((p) => loaded.profile.permissions.includes(p))) {
      throw new ForbiddenException('Your designation does not allow this');
    }
  }

  handleRequest<TUser = any>(err: any, user: TUser, info: any): TUser {
    if (err || !user) {
      throw err || new UnauthorizedException('Invalid or expired access token');
    }
    return user;
  }
}
