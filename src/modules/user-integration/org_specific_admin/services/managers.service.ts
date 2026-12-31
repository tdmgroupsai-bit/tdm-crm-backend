import {
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRole, VerificationTokenType } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { MailService } from '../../../mail/mail.service';
import { VerificationService } from '../../../verification/verification.service';
import { EmailChangeService } from '../../../verification/email-change.service';
import { UserDeletionService } from '../../../../common/services/user-deletion.service';
import { CreateManagerDto } from '../dto/create-manager.dto';
import { UpdateManagerDto } from '../dto/update-manager.dto';
import { DeleteManagerDto } from '../dto/delete-manager.dto';
import { hasPermission } from '../../../../common/access/access.util';
import { PeopleService } from '../../../people/services/people.service';
import {
  assertCanManageLegacy,
  defaultManagerId,
  designationIdForLegacyRole,
  legacyTeamWhere,
} from '../../common/legacy-accounts';

const SALT_ROUNDS = 12;

/**
 * The old "Managers" admin screen. A Manager is anyone with the MANAGER
 * legacy role (Director down to RM); new ones are added as SSH. Everything is
 * scoped to the caller's team — the whole org for the MD / a system admin —
 * and needs `users.manage` (`users.move` to deactivate or delete).
 */
@Injectable()
export class ManagersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly verificationService: VerificationService,
    private readonly emailChangeService: EmailChangeService,
    private readonly userDeletionService: UserDeletionService,
    private readonly people: PeopleService,
  ) {}

  private buildVerifyUrl(token: string): string {
    const origins = this.configService
      .getOrThrow<string>('CORS_ORIGINS')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    const frontendUrl = origins[origins.length - 1];

    if (!frontendUrl) {
      throw new InternalServerErrorException('CORS_ORIGINS is not configured');
    }

    return `${frontendUrl.replace(/\/$/, '')}/verify-email?token=${token}`;
  }

  private assertAdmin(actor: AuthenticatedUser) {
    if (actor.access ? !hasPermission(actor, 'users.manage') : actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Your designation does not allow you to manage people');
    }
  }

  private async getOrgScopedManager(actor: AuthenticatedUser, id: string) {
    const manager = await this.prisma.user.findUnique({ where: { id } });

    if (
      !manager ||
      manager.isDeleted ||
      manager.organizationId !== actor.organizationId ||
      manager.role !== UserRole.MANAGER
    ) {
      throw new NotFoundException('Manager not found');
    }
    if (actor.access) assertCanManageLegacy(actor, manager, 'a Manager');

    return manager;
  }

  /** Adds an SSH under `managerId` (someone in the caller's team) or the caller, through PeopleService. */
  async createManager(actor: AuthenticatedUser, dto: CreateManagerDto) {
    this.assertAdmin(actor);

    if (actor.access) {
      const created = await this.people.create(actor, {
        email: dto.email,
        password: dto.password,
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
        designationId: await designationIdForLegacyRole(this.prisma, actor.organizationId, UserRole.MANAGER),
        managerId: await defaultManagerId(this.prisma, actor, dto.managerId),
      });
      const { passwordHash: _omit, ...manager } = await this.prisma.user.findUniqueOrThrow({ where: { id: created.id } });
      return { ...manager, emailDelivery: created.emailDelivery };
    }

    const existing = await this.prisma.user.findUnique({
      where: {
        organizationId_email: { organizationId: actor.organizationId, email: dto.email },
      },
    });
    if (existing) {
      throw new ConflictException('A user with this email already exists in your organization');
    }

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const { manager, organization } = await this.prisma.$transaction(async (tx) => {
      const newManager = await tx.user.create({
        data: {
          organizationId: actor.organizationId,
          email: dto.email,
          passwordHash,
          firstName: dto.firstName,
          lastName: dto.lastName,
          phone: dto.phone,
          role: UserRole.MANAGER,
          createdById: actor.userId,
          isVerified: false,
          isTemporaryPassword: true,
        },
      });

      await tx.userAuditLog.create({
        data: {
          action: 'ADMIN_CREATED', // reused enum value — see note on Manager-specific actions
          performedById: actor.userId,
          targetUserId: newManager.id,
        },
      });

      const org = await tx.organization.findUniqueOrThrow({ where: { id: actor.organizationId } });

      return { manager: newManager, organization: org };
    });

    // Manager row is already committed — surface a failed invite email as a
    // warning on the response instead of failing the whole creation.
    const token = await this.verificationService.issueToken(manager.id, VerificationTokenType.USER_VERIFY);
    const emailDelivery = await this.mailService.attempt(() =>
      this.mailService.sendTeamMemberInvite({
        to: manager.email,
        name: manager.firstName,
        orgName: organization.name,
        roleLabel: 'Manager',
        tempPassword: dto.password,
        verifyUrl: this.buildVerifyUrl(token),
      }),
    );

    return { ...manager, emailDelivery };
  }

  /** Resends a fresh 24h verification link to a Manager who hasn't verified yet. */
  async resendVerification(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);

    const manager = await this.getOrgScopedManager(actor, id);
    if (manager.isVerified) {
      throw new ConflictException('This manager has already verified their account');
    }

    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: actor.organizationId } });
    const token = await this.verificationService.issueToken(manager.id, VerificationTokenType.USER_VERIFY);
    await this.mailService.sendVerificationReminder({
      to: manager.email,
      name: manager.firstName,
      orgName: organization.name,
      verifyUrl: this.buildVerifyUrl(token),
      origin: 'organization',
    });

    return { success: true };
  }

  async findAll(actor: AuthenticatedUser) {
    this.assertAdmin(actor);

    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        role: UserRole.MANAGER,
        isDeleted: false,
        ...legacyTeamWhere(actor),
      },
      select: {
        id: true,
        managerId: true,
        designation: { select: { code: true, name: true, level: true } },
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        isActive: true,
        isVerified: true,
        verifiedAt: true,
        isTemporaryPassword: true,
        createdAt: true,
        createdById: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    return this.getOrgScopedManager(actor, id);
  }

  async updateManager(actor: AuthenticatedUser, id: string, dto: UpdateManagerDto) {
    this.assertAdmin(actor);
    const manager = await this.getOrgScopedManager(actor, id);

    // Re-sending the current address must not reset verification.
    const emailChanged = dto.email !== undefined && dto.email !== manager.email.toLowerCase();

    if (emailChanged) {
      const existing = await this.prisma.user.findUnique({
        where: {
          organizationId_email: { organizationId: actor.organizationId, email: dto.email! },
        },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException('A user with this email already exists in your organization');
      }
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: {
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
      },
    });

    if (!emailChanged) {
      return updated;
    }

    const { user, emailDelivery } = await this.emailChangeService.changeEmail(id, dto.email!);
    return { ...user, emailDelivery };
  }

  /** For signed-in people this is PeopleService.deactivate: leads round-robin, reports move up (`users.move`). */
  async deactivateManager(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    const manager = await this.getOrgScopedManager(actor, id);

    if (!manager.isActive) {
      throw new ConflictException('Manager is already deactivated');
    }
    if (actor.access) {
      await this.people.deactivate(actor, id, { leadsMode: 'ROUND_ROBIN_TEAM' });
      return { message: 'Manager deactivated successfully', id };
    }

    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { isActive: false } }),
      this.prisma.userAuditLog.create({
        data: {
          action: 'ADMIN_DEACTIVATED', // reused enum value — see note on Manager-specific actions
          performedById: actor.userId,
          targetUserId: id,
        },
      }),
    ]);

    return { message: 'Manager deactivated successfully', id };
  }

  async reactivateManager(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    const manager = await this.getOrgScopedManager(actor, id);

    if (manager.isActive) {
      throw new ConflictException('Manager is already active');
    }
    if (actor.access) {
      await this.people.reactivate(actor, id);
      return { message: 'Manager reactivated successfully', id };
    }

    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { isActive: true } }),
      this.prisma.userAuditLog.create({
        data: {
          action: 'ADMIN_REACTIVATED', // reused enum value — see note on Manager-specific actions
          performedById: actor.userId,
          targetUserId: id,
        },
      }),
    ]);

    return { message: 'Manager reactivated successfully', id };
  }

  async deleteManager(actor: AuthenticatedUser, id: string, dto: DeleteManagerDto) {
    this.assertAdmin(actor);
    await this.getOrgScopedManager(actor, id);

    const manager = await this.userDeletionService.getDeletableUser(actor, id);
    await this.userDeletionService.deleteUser(actor, manager, dto);

    return { message: 'Manager deleted successfully', id };
  }
}
