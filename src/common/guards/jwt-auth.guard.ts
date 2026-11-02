import { ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { currentRequestContext } from '../auth/request-context';
import { SESSION_ONLY_KEY } from '../auth/session-only.decorator';
import { isPersonalAccessToken, PersonalAccessTokenService } from '../auth/personal-access-token.service';

/**
 * Accepts a normal sign-in (JWT access token) or a personal access token
 * ("tdm_pat_…", used by apps acting for the user such as the AI connector).
 * Routes marked @SessionOnly() refuse personal access tokens.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(
    private readonly personalAccessTokens: PersonalAccessTokenService,
    private readonly reflector: Reflector,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers?.authorization ?? '')?.[1];
    if (!token || !isPersonalAccessToken(token)) {
      return (await super.canActivate(context)) as boolean;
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
    return true;
  }

  handleRequest<TUser = any>(err: any, user: TUser, info: any): TUser {
    if (err || !user) {
      throw err || new UnauthorizedException('Invalid or expired access token');
    }
    return user;
  }
}
