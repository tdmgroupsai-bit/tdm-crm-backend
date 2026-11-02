import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OrganizationStatus, Prisma, UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../decorators/current-user.decorator';

export const PERSONAL_ACCESS_TOKEN_PREFIX = 'tdm_pat_';
const MAX_ACTIVE_PER_USER = 20;
const DEFAULT_LIFETIME_DAYS = 90;
const DAY_MS = 86_400_000;
// lastUsedAt is a hint for the user, not an audit log: one write a minute is plenty.
const LAST_USED_RESOLUTION_MS = 60_000;

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export function isPersonalAccessToken(token: string): boolean {
  return token.startsWith(PERSONAL_ACCESS_TOKEN_PREFIX);
}

export interface CreatedPersonalAccessToken {
  id: string;
  name: string;
  /** Shown once, here; only its hash is kept. */
  token: string;
  tokenPrefix: string;
  expiresAt: Date;
  createdAt: Date;
}

const LISTED_FIELDS = {
  id: true,
  name: true,
  tokenPrefix: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
} satisfies Prisma.PersonalAccessTokenSelect;

@Injectable()
export class PersonalAccessTokenService {
  private readonly logger = new Logger(PersonalAccessTokenService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Issues a token for the signed-in user. Only from a normal sign-in (the
   * route is @SessionOnly), and never for Super Admins. Past the per-user cap
   * the least recently used token is revoked, so reconnecting an app over and
   * over can't lock anyone out.
   */
  async create(actor: AuthenticatedUser, name: string, lifetimeDays = DEFAULT_LIFETIME_DAYS): Promise<CreatedPersonalAccessToken> {
    if (actor.tokenId) {
      throw new ForbiddenException('A personal access token cannot create other tokens.');
    }
    if (actor.role === UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Super Admin accounts cannot have personal access tokens.');
    }

    const now = new Date();
    const active = await this.prisma.personalAccessToken.findMany({
      where: { userId: actor.userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: [{ lastUsedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      select: { id: true },
    });
    const overflow = active.slice(0, Math.max(0, active.length - MAX_ACTIVE_PER_USER + 1)).map((t) => t.id);

    const token = `${PERSONAL_ACCESS_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const [, created] = await this.prisma.$transaction([
      this.prisma.personalAccessToken.updateMany({ where: { id: { in: overflow } }, data: { revokedAt: now } }),
      this.prisma.personalAccessToken.create({
        data: {
          userId: actor.userId,
          name: name.trim(),
          tokenHash: hash(token),
          tokenPrefix: token.slice(0, PERSONAL_ACCESS_TOKEN_PREFIX.length + 6),
          expiresAt: new Date(now.getTime() + lifetimeDays * DAY_MS),
        },
      }),
    ]);

    return { id: created.id, name: created.name, token, tokenPrefix: created.tokenPrefix, expiresAt: created.expiresAt, createdAt: created.createdAt };
  }

  /** The user's working tokens, newest first; `current` marks the one this request came in with. */
  async list(actor: AuthenticatedUser) {
    const tokens = await this.prisma.personalAccessToken.findMany({
      where: { userId: actor.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: LISTED_FIELDS,
    });
    return tokens.map((t) => ({ ...t, current: t.id === actor.tokenId }));
  }

  /** Revokes one of the user's own tokens; "current" = the token this request came in with. */
  async revoke(actor: AuthenticatedUser, id: string): Promise<{ success: boolean }> {
    const tokenId = id === 'current' ? actor.tokenId : id;
    if (!tokenId) {
      throw new BadRequestException('"current" only works when signed in with a personal access token.');
    }
    const { count } = await this.prisma.personalAccessToken.updateMany({
      where: { id: tokenId, userId: actor.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (!count) throw new NotFoundException('Token not found');
    return { success: true };
  }

  /** Ends every token of a user (password reset). */
  async revokeAllForUser(userId: string, tx: Prisma.TransactionClient = this.prisma): Promise<void> {
    await tx.personalAccessToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  /**
   * The user behind a token, or null. Checked fresh on every request: a
   * deactivated, deleted or unverified user, or a suspended organization,
   * loses access at once.
   */
  async authenticate(token: string): Promise<AuthenticatedUser | null> {
    if (!isPersonalAccessToken(token) || token.length > 200) return null;
    const record = await this.prisma.personalAccessToken.findUnique({
      where: { tokenHash: hash(token) },
      include: { user: { include: { organization: { select: { status: true } } } } },
    });
    const now = Date.now();
    if (!record || record.revokedAt || record.expiresAt.getTime() <= now) return null;

    const { user } = record;
    if (
      !user.isActive ||
      user.isDeleted ||
      !user.isVerified ||
      user.role === UserRole.SUPER_ADMIN ||
      user.organization.status !== OrganizationStatus.ACTIVE
    ) {
      return null;
    }

    if (!record.lastUsedAt || now - record.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
      this.prisma.personalAccessToken
        .update({ where: { id: record.id }, data: { lastUsedAt: new Date(now) } })
        .catch((err) => this.logger.warn(`Could not update lastUsedAt: ${err.message}`));
    }

    return {
      userId: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      tokenId: record.id,
      via: record.name,
    };
  }
}
