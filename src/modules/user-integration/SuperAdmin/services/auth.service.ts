import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { User, UserRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { LoginDto } from '../dto/login.dto';
import { RefreshTokenDto } from '../dto/refresh-token.dto';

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
        expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '15m'),
      },
    );
  }

  private async issueRefreshToken(userId: string): Promise<string> {
    const random = crypto.randomBytes(48).toString('hex');
    const rawToken = `${Buffer.from(userId).toString('base64url')}.${random}`;
    const tokenHash = this.hashOpaqueToken(rawToken);

    const refreshExpiresIn = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');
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

  private parseDurationMs(duration: string): number {
    const match = /^(\d+)([smhd])$/.exec(duration.trim());
    if (!match) {
      return 7 * 24 * 60 * 60 * 1000;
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
  async login(dto: LoginDto): Promise<TokenPair & { user: Partial<User> }> {
    return this.authenticate(dto, (role) => role !== UserRole.SUPER_ADMIN);
  }

  /** Super admin portal login — only SUPER_ADMIN accounts may authenticate here. */
  async superAdminLogin(dto: LoginDto): Promise<TokenPair & { user: Partial<User> }> {
    return this.authenticate(dto, (role) => role === UserRole.SUPER_ADMIN);
  }

  private async authenticate(
    dto: LoginDto,
    isRoleAllowed: (role: UserRole) => boolean,
  ): Promise<TokenPair & { user: Partial<User> }> {
    const user = await this.prisma.user.findFirst({
      where: { email: dto.email.toLowerCase(), isActive: true },
    });

    if (!user || !isRoleAllowed(user.role)) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const passwordMatches = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const accessToken = this.generateAccessToken(user);
    const refreshToken = await this.issueRefreshToken(user.id);

    return {
      accessToken,
      refreshToken,
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '15m'),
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
    const parts = dto.refreshToken.split('.');
    if (parts.length !== 2) {
      throw new UnauthorizedException('Malformed refresh token');
    }

    let userId: string;
    try {
      userId = Buffer.from(parts[0], 'base64url').toString('utf-8');
    } catch {
      throw new UnauthorizedException('Malformed refresh token');
    }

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

    // Rotate: revoke the used token and issue a fresh pair.
    await this.prisma.refreshToken.update({
      where: { id: storedToken.id },
      data: { revoked: true },
    });

    const accessToken = this.generateAccessToken(user);
    const refreshToken = await this.issueRefreshToken(user.id);

    return {
      accessToken,
      refreshToken,
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '15m'),
    };
  }

  async logout(dto: RefreshTokenDto): Promise<{ success: boolean }> {
    const parts = dto.refreshToken.split('.');
    if (parts.length !== 2) {
      throw new BadRequestException('Malformed refresh token');
    }
    const userId = Buffer.from(parts[0], 'base64url').toString('utf-8');
    const tokenHash = this.hashOpaqueToken(dto.refreshToken);

    const result = await this.prisma.refreshToken.updateMany({
      where: { userId, tokenHash, revoked: false },
      data: { revoked: true },
    });

    return { success: result.count > 0 };
  }
}
