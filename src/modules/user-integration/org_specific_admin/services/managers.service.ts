import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { CreateManagerDto } from '../dto/create-manager.dto';
import { UpdateManagerDto } from '../dto/update-manager.dto';
import { DeleteManagerDto } from '../dto/delete-manager.dto';

const SALT_ROUNDS = 12;

@Injectable()
export class ManagersService {
  constructor(private readonly prisma: PrismaService) {}

  private assertAdmin(actor: AuthenticatedUser) {
    if (actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only an Admin can manage Managers');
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

    return manager;
  }

  async createManager(actor: AuthenticatedUser, dto: CreateManagerDto) {
    this.assertAdmin(actor);

    const existing = await this.prisma.user.findUnique({
      where: {
        organizationId_email: { organizationId: actor.organizationId, email: dto.email },
      },
    });
    if (existing) {
      throw new ConflictException('A user with this email already exists in your organization');
    }

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const manager = await this.prisma.$transaction(async (tx) => {
      const newManager = await tx.user.create({
        data: {
          organizationId: actor.organizationId,
          email: dto.email,
          passwordHash,
          firstName: dto.firstName,
          lastName: dto.lastName,
          role: UserRole.MANAGER,
          createdById: actor.userId,
        },
      });

      await tx.userAuditLog.create({
        data: {
          action: 'ADMIN_CREATED', // reused enum value — see note on Manager-specific actions
          performedById: actor.userId,
          targetUserId: newManager.id,
        },
      });

      return newManager;
    });

    return manager;
  }

  async findAll(actor: AuthenticatedUser) {
    this.assertAdmin(actor);

    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        role: UserRole.MANAGER,
        isDeleted: false,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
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
    await this.getOrgScopedManager(actor, id);

    if (dto.email) {
      const existing = await this.prisma.user.findUnique({
        where: {
          organizationId_email: { organizationId: actor.organizationId, email: dto.email },
        },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException('A user with this email already exists in your organization');
      }
    }

    return this.prisma.user.update({
      where: { id },
      data: {
        email: dto.email,
        firstName: dto.firstName,
        lastName: dto.lastName,
      },
    });
  }

  async deactivateManager(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    const manager = await this.getOrgScopedManager(actor, id);

    if (!manager.isActive) {
      throw new ConflictException('Manager is already deactivated');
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

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: { isDeleted: true, deletedAt: new Date(), isActive: false },
      }),
      this.prisma.userAuditLog.create({
        data: {
          action: 'ADMIN_DELETED', // reused enum value — see note on Manager-specific actions
          performedById: actor.userId,
          targetUserId: id,
          reason: dto.reason,
        },
      }),
    ]);

    return { message: 'Manager deleted successfully', id };
  }
}
