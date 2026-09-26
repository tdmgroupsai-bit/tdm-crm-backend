import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { User, UserRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { CreateUserDto } from '../dto/create-user.dto';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { DeleteUserDto } from '../dto/delete-user.dto';
import { stripDeletedMarker, UserDeletionService } from '../../../../common/services/user-deletion.service';

const SALT_ROUNDS = 12;
const PRIVILEGED_ROLES: UserRole[] = [UserRole.SUPER_ADMIN, UserRole.ADMIN];

// Which roles a given role is permitted to create.
const CREATION_MATRIX: Record<UserRole, UserRole[]> = {
  SUPER_ADMIN: [UserRole.ADMIN],
  ADMIN: [UserRole.MANAGER],
  MANAGER: [UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT],
  PRESALES: [],
  POSTSALES: [],
  AGENT: [],
};

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userDeletionService: UserDeletionService,
  ) {}

  private sanitize(user: User): Omit<User, 'passwordHash'> {
    const { passwordHash, ...rest } = user;
    return { ...rest, email: stripDeletedMarker(rest.email) };
  }

  async createUser(actor: AuthenticatedUser, dto: CreateUserDto): Promise<Omit<User, 'passwordHash'>> {
    const allowedRoles = CREATION_MATRIX[actor.role] ?? [];
    if (!allowedRoles.includes(dto.role)) {
      throw new ForbiddenException(
        `A user with role ${actor.role} cannot create accounts with role ${dto.role}`,
      );
    }

    let managerId: string | null = null;

    if (actor.role === UserRole.MANAGER) {
      // Managers may only build their own team.
      managerId = actor.userId;
    } else if (dto.managerId) {
      const manager = await this.prisma.user.findFirst({
        where: { id: dto.managerId, organizationId: actor.organizationId },
      });
      if (!manager) {
        throw new BadRequestException('managerId does not reference a user in your organization');
      }
      managerId = manager.id;
    }

    const existing = await this.prisma.user.findFirst({
      where: { organizationId: actor.organizationId, email: dto.email.toLowerCase() },
    });
    if (existing) {
      throw new ConflictException('A user with this email already exists in the organization');
    }

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const created = await this.prisma.user.create({
      data: {
        organizationId: actor.organizationId,
        email: dto.email.toLowerCase(),
        passwordHash,
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
        role: dto.role,
        createdById: actor.userId,
        managerId,
      },
    });

    return this.sanitize(created);
  }

  /**
   * Lists the org's users (a Manager only sees their own team). `deleted`
   * switches to the archive of deleted accounts, Admin-only, so their
   * history (attendance, leads, activity) can still be opened.
   */
  async findAll(actor: AuthenticatedUser, deleted = false): Promise<Omit<User, 'passwordHash'>[]> {
    if (deleted && !PRIVILEGED_ROLES.includes(actor.role)) {
      throw new ForbiddenException('Only Admins or Super Admins can view deleted users');
    }

    const where =
      actor.role === UserRole.MANAGER
        ? { organizationId: actor.organizationId, managerId: actor.userId, isDeleted: deleted }
        : { organizationId: actor.organizationId, isDeleted: deleted };

    const users = await this.prisma.user.findMany({
      where,
      orderBy: deleted ? { deletedAt: 'desc' } : { createdAt: 'desc' },
    });
    return users.map((u: User) => this.sanitize(u));
  }

  async findOne(actor: AuthenticatedUser, id: string): Promise<Omit<User, 'passwordHash'>> {
    const user = await this.prisma.user.findUnique({ where: { id } });

    if (!user || user.organizationId !== actor.organizationId) {
      throw new NotFoundException('User not found');
    }

    if (actor.role === UserRole.MANAGER && user.managerId !== actor.userId && user.id !== actor.userId) {
      throw new ForbiddenException('You may only view members of your own team');
    }

    return this.sanitize(user);
  }

  private async findManageable(actor: AuthenticatedUser, id: string) {
    if (!PRIVILEGED_ROLES.includes(actor.role)) {
      throw new ForbiddenException('Only Admins or Super Admins can change account status');
    }

    const target = await this.findOne(actor, id);
    if (target.isDeleted) {
      throw new NotFoundException('User not found');
    }
    if (target.id === actor.userId) {
      throw new ForbiddenException('You cannot change the status of your own account');
    }
    return target;
  }

  async deactivate(actor: AuthenticatedUser, id: string): Promise<Omit<User, 'passwordHash'>> {
    const target = await this.findManageable(actor, id);
    if (!target.isActive) {
      throw new ConflictException('User is already deactivated');
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: target.id }, data: { isActive: false } }),
      this.prisma.userAuditLog.create({
        data: { action: 'ADMIN_DEACTIVATED', performedById: actor.userId, targetUserId: target.id },
      }),
    ]);

    return this.sanitize(updated);
  }

  async reactivate(actor: AuthenticatedUser, id: string): Promise<Omit<User, 'passwordHash'>> {
    const target = await this.findManageable(actor, id);
    if (target.isActive) {
      throw new ConflictException('User is already active');
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: target.id }, data: { isActive: true } }),
      this.prisma.userAuditLog.create({
        data: { action: 'ADMIN_REACTIVATED', performedById: actor.userId, targetUserId: target.id },
      }),
    ]);

    return this.sanitize(updated);
  }

  /** What deleting this user would hand over, and to whom it can go — drives the delete dialog. */
  async getDeletionImpact(actor: AuthenticatedUser, id: string) {
    const target = await this.userDeletionService.getDeletableUser(actor, id);
    return this.userDeletionService.getImpact(actor, target);
  }

  async deleteUser(actor: AuthenticatedUser, id: string, dto: DeleteUserDto) {
    const target = await this.userDeletionService.getDeletableUser(actor, id);
    await this.userDeletionService.deleteUser(actor, target, dto);
    return { message: 'User deleted successfully', id };
  }
}
