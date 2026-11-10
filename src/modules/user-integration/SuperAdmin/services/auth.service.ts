import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { NotificationType, User, UserRole, VerificationTokenType } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { MailService } from '../../../mail/mail.service';
import { MailDeliveryException } from '../../../mail/mail-delivery.exception';
import { VerificationService } from '../../../verification/verification.service';
import { LoginRateLimiter } from '../../../../common/auth/login-rate-limiter.service';
import { PersonalAccessTokenService } from '../../../../common/auth/personal-access-token.service';
import { LoginDto } from '../dto/login.dto';
import { RefreshTokenDto } from '../dto/refresh-token.dto';
import { VerifyEmailDto } from '../dto/verify-email.dto';
import { ForgotPasswordDto } from '../dto/forgot-password.dto';
import { ResetPasswordDto } from '../dto/reset-password.dto';

const SALT_ROUNDS = 12;

/** Sliding: every refresh issues a token good for this long again, so only a year without opening the CRM ends a session. */
const DEFAULT_REFRESH_EXPIRES_IN = '365d';

/**
 * Reset codes only reach the user by email, so a broken mailer means the
 * password genuinely cannot be changed right now. Saying so beats the old
 * behaviour of claiming a code was sent that never left the server.
 */
function passwordResetUnavailable(reason: string): ServiceUnavailableException {
  return new ServiceUnavailableException(
    `Your password can't be changed at the moment — we couldn't email the reset code because ${reason}. ` +
      'Please try again later or contact your administrator.',
  );
}

interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly verificationService: VerificationService,
    private readonly rateLimiter: LoginRateLimiter,
    private readonly personalAccessTokens: PersonalAccessTokenService,
  ) {}

  private hashOpaqueToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private generateAccessToken(user: Pick<User, 'id' | 'email' | 'role' | 'organizationId'>): string {
    return this.jwtService.sign(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        organizationId: user.organizationId,
      },
      {
        secret: this.configService.get<string>('JWT_ACCESS_SECRET', 'dev-access-secret'),
        expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '1h'),
      },
    );
  }

  /**
   * Refresh tokens are `<userId>.<random>`, plus `.<id of the token it replaced>`
   * once rotated. The whole string is hashed, so that last part can't be swapped.
   */
  private async issueRefreshToken(userId: string, replacesId?: string): Promise<string> {
    const random = crypto.randomBytes(48).toString('hex');
    const rawToken = [Buffer.from(userId).toString('base64url'), random, replacesId].filter(Boolean).join('.');
    const tokenHash = this.hashOpaqueToken(rawToken);

    const refreshExpiresIn = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', DEFAULT_REFRESH_EXPIRES_IN);
    const expiresAt = new Date(Date.now() + this.parseDurationMs(refreshExpiresIn));

    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash,
        expiresAt,
      },
    });

    return rawToken;
  }

  /** Null for anything that isn't `<userId>.<random>` or `<userId>.<random>.<replaced token id>`. */
  private parseRefreshToken(rawToken: string): { userId: string; replacesId?: string } | null {
    const parts = rawToken.split('.');
    if (parts.length !== 2 && parts.length !== 3) return null;
    return { userId: Buffer.from(parts[0], 'base64url').toString('utf-8'), replacesId: parts[2] };
  }

  private parseDurationMs(duration: string): number {
    const match = /^(\d+)([smhd])$/.exec(duration.trim());
    if (!match) {
      return this.parseDurationMs(DEFAULT_REFRESH_EXPIRES_IN);
    }
    const value = parseInt(match[1], 10);
    const unit = match[2];
    const unitMs: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    return value * unitMs[unit];
  }

  /**
   * Standard workspace login. SUPER_ADMIN accounts are deliberately excluded here —
   * they may only authenticate through `superAdminLogin` (the hidden portal), even
   * with valid credentials, so the public /login page can never seat a super admin.
   */
  async login(dto: LoginDto, ip?: string): Promise<TokenPair & { user: Partial<User> }> {
    return this.authenticate(dto, (role) => role !== UserRole.SUPER_ADMIN, ip);
  }

  /** Super admin portal login — only SUPER_ADMIN accounts may authenticate here. */
  async superAdminLogin(dto: LoginDto, ip?: string): Promise<TokenPair & { user: Partial<User> }> {
    return this.authenticate(dto, (role) => role === UserRole.SUPER_ADMIN, ip);
  }

  private async authenticate(
    dto: LoginDto,
    isRoleAllowed: (role: UserRole) => boolean,
    ip?: string,
  ): Promise<TokenPair & { user: Partial<User> }> {
    const email = dto.email.toLowerCase();
    const { loginFailuresPerAccount: perAccount, loginFailuresPerIp: perIp } = this.rateLimiter;
    // Checked before the password, so a paused account stays paused even for the right one.
    this.rateLimiter.assertAllowed([perAccount, email], [perIp, ip]);
    const failed = () => {
      this.rateLimiter.record([perAccount, email], [perIp, ip]);
      return new UnauthorizedException('Invalid email or password');
    };

    const user = await this.prisma.user.findFirst({
      where: { email, isActive: true },
    });

    if (!user || !isRoleAllowed(user.role)) {
      throw failed();
    }

    const passwordMatches = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordMatches) {
      throw failed();
    }
    this.rateLimiter.clear(perAccount, email);

    if (!user.isVerified) {
      throw new UnauthorizedException('Please verify your account using the link emailed to you before logging in.');
    }

    const accessToken = this.generateAccessToken(user);
    const refreshToken = await this.issueRefreshToken(user.id);

    return {
      accessToken,
      refreshToken,
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '1h'),
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        organizationId: user.organizationId,
      },
    };
  }

  async refresh(dto: RefreshTokenDto): Promise<TokenPair> {
    const parsed = this.parseRefreshToken(dto.refreshToken);
    if (!parsed) {
      throw new UnauthorizedException('Malformed refresh token');
    }
    const { userId, replacesId } = parsed;

    const tokenHash = this.hashOpaqueToken(dto.refreshToken);

    const storedToken = await this.prisma.refreshToken.findFirst({
      where: { userId, tokenHash, revoked: false },
    });

    if (!storedToken || storedToken.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token is invalid or expired');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('User no longer active');
    }

    // Rotate, but leave the presented token working until its replacement is
    // used: if this reply never reaches the browser (laptop asleep, Wi-Fi drop,
    // tab closed mid-request) the browser can try again with the token it still
    // has, instead of being logged out. Using a replacement ends the token it replaced.
    if (replacesId) {
      await this.prisma.refreshToken.updateMany({
        where: { id: replacesId, userId, revoked: false },
        data: { revoked: true },
      });
    }

    const accessToken = this.generateAccessToken(user);
    const refreshToken = await this.issueRefreshToken(user.id, storedToken.id);

    return {
      accessToken,
      refreshToken,
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '1h'),
    };
  }

  async logout(dto: RefreshTokenDto): Promise<{ success: boolean }> {
    const parsed = this.parseRefreshToken(dto.refreshToken);
    if (!parsed) {
      throw new BadRequestException('Malformed refresh token');
    }
    const { userId, replacesId } = parsed;
    const tokenHash = this.hashOpaqueToken(dto.refreshToken);

    const result = await this.prisma.refreshToken.updateMany({
      where: { userId, tokenHash, revoked: false },
      data: { revoked: true },
    });

    // The token this one replaced still works until this one is used, so end it too.
    if (result.count > 0 && replacesId) {
      await this.prisma.refreshToken.updateMany({
        where: { id: replacesId, userId, revoked: false },
        data: { revoked: true },
      });
    }

    return { success: result.count > 0 };
  }

  /**
   * Consumes an emailed verification token. For ORG_ADMIN_VERIFY tokens this
   * also marks the organization itself verified, since the org was created
   * together with this admin and has nothing else to verify.
   */
  async verifyEmail(dto: VerifyEmailDto): Promise<{ success: boolean }> {
    const { userId, type, organizationId } = await this.verificationService.consumeToken(dto.token);

    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: userId },
        data: { isVerified: true, verifiedAt: new Date() },
      });

      if (type === VerificationTokenType.ORG_ADMIN_VERIFY && organizationId) {
        await tx.organization.update({
          where: { id: organizationId },
          data: { isVerified: true, verifiedAt: new Date() },
        });
      }

      await tx.notification.create({
        data: {
          organizationId: user.organizationId,
          userId: user.id,
          type: NotificationType.GENERIC,
          title: 'Account verified',
          message: 'Your account has been verified. You can now log in.',
        },
      });
    });

    return { success: true };
  }

  /**
   * Returns a generic success response whether or not the email matches an
   * account, to avoid leaking which emails are registered — but reports an
   * outright mail failure, since otherwise the user waits for a code that is
   * never coming.
   */
  async forgotPassword(dto: ForgotPasswordDto, ip?: string): Promise<{ success: boolean }> {
    const { resetsPerAccount, resetsPerIp } = this.rateLimiter;
    this.rateLimiter.assertAllowed([resetsPerAccount, dto.email.toLowerCase()], [resetsPerIp, ip]);
    this.rateLimiter.record([resetsPerAccount, dto.email.toLowerCase()], [resetsPerIp, ip]);

    // Checked before the lookup so an unconfigured mailer fails identically
    // for registered and unregistered emails, keeping the generic response
    // below meaningful.
    if (!this.mailService.isConfigured) {
      throw passwordResetUnavailable('email delivery is not configured on the server');
    }

    const user = await this.prisma.user.findFirst({
      where: { email: dto.email.toLowerCase(), isActive: true, isDeleted: false },
      include: { organization: { select: { name: true } } },
    });

    if (user) {
      const otp = await this.verificationService.issueOtp(user.id);
      try {
        await this.mailService.sendPasswordResetOtp({
          to: user.email,
          name: user.firstName,
          otp,
          // Super Admins sit inside a seeded org that means nothing to them, so
          // they get platform branding instead of that org's name.
          orgName: user.role === UserRole.SUPER_ADMIN ? null : user.organization.name,
        });
      } catch (error) {
        if (error instanceof MailDeliveryException) {
          throw passwordResetUnavailable(error.reason);
        }
        throw error;
      }
    }

    return { success: true };
  }

  async resetPassword(dto: ResetPasswordDto, ip?: string): Promise<{ success: boolean }> {
    // Each OTP already allows only a few tries; this stops one IP from cycling through accounts.
    this.rateLimiter.assertAllowed([this.rateLimiter.resetsPerIp, ip]);
    this.rateLimiter.record([this.rateLimiter.resetsPerIp, ip]);

    const user = await this.prisma.user.findFirst({
      where: { email: dto.email.toLowerCase(), isActive: true, isDeleted: false },
    });

    if (!user) {
      throw new BadRequestException('Incorrect OTP.');
    }

    await this.verificationService.verifyOtp(user.id, dto.otp);

    const passwordHash = await bcrypt.hash(dto.newPassword, SALT_ROUNDS);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash, isTemporaryPassword: false },
      });

      // An OTP reset implies the account may have been recovered from a
      // compromised state — revoke every existing session, unlike an
      // in-session profile password change which keeps the current one alive.
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revoked: false },
        data: { revoked: true },
      });
      await this.personalAccessTokens.revokeAllForUser(user.id, tx);

      await tx.notification.create({
        data: {
          organizationId: user.organizationId,
          userId: user.id,
          type: NotificationType.GENERIC,
          title: 'Password reset',
          message: 'Your password was reset using the OTP sent to your email.',
        },
      });
    });

    return { success: true };
  }
}
