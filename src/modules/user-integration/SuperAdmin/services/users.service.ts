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
import { isOrgWide } from '../../../../common/access/access.util';
import { PeopleService } from '../../../people/services/people.service';
import {
  assertCanManageLegacy,
  defaultManagerId,
  designationIdForLegacyRole,
  legacyTeamWhere,
} from '../../common/legacy-accounts';

const SALT_ROUNDS = 12;
const PRIVILEGED_ROLES: UserRole[] = [UserRole.SUPER_ADMIN, UserRole.ADMIN];

// Legacy rule for actors without an access profile: which roles a given role
// is permitted to create. Signed-in people go through PeopleService instead
// (designation below their own, reporting to someone in their team).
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
    private readonly people: PeopleService,
  ) {}

  private sanitize(user: User): Omit<User, 'passwordHash'> {
    const { passwordHash, ...rest } = user;
    return { ...rest, email: stripDeletedMarker(rest.email) };
  }

  /**
   * Thin wrapper over adding a person: MANAGER becomes an SSH and the sales
   * roles an SE, reporting to `managerId` (someone in the caller's team) or
   * the caller. Everything else — designation below the caller's, hierarchy
   * rebuild, notifications up the chain, the invite email — is PeopleService.
   * The Super Admin keeps the old path (creating Admins in their own org).
   */
  async createUser(actor: AuthenticatedUser, dto: CreateUserDto) {
    if (actor.access && actor.role !== UserRole.SUPER_ADMIN) {
      const designationId = await designationIdForLegacyRole(this.prisma, actor.organizationId, dto.role);
      const managerId = await defaultManagerId(this.prisma, actor, dto.managerId);
      const created = await this.people.create(actor, {
        email: dto.email.toLowerCase(),
        password: dto.password,
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
        designationId,
        managerId,
      });
      const user = await this.prisma.user.findUniqueOrThrow({ where: { id: created.id } });
      return { ...this.sanitize(user), emailDelivery: created.emailDelivery };
    }
    return this.createUserLegacy(actor, dto);
  }

  private async createUserLegacy(actor: AuthenticatedUser, dto: CreateUserDto): Promise<Omit<User, 'passwordHash'>> {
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
   * Lists the org's users: everyone below the caller in the reporting tree
   * (the whole org for the MD / a system admin). `deleted` switches to the
   * archive of deleted accounts — org-wide callers only — so their history
   * (attendance, leads, activity) can still be opened.
   */
  async findAll(actor: AuthenticatedUser, deleted = false): Promise<Omit<User, 'passwordHash'>[]> {
    if (deleted && !isOrgWide(actor)) {
      throw new ForbiddenException('Only the MD or a system admin can view deleted users');
    }

    const where = { organizationId: actor.organizationId, isDeleted: deleted, ...(deleted ? {} : legacyTeamWhere(actor)) };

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

    // Yourself, your own manager, or anyone below you (anyone for the MD / a system admin).
    const isSelfOrManager = user.id === actor.userId || (!!actor.access && user.id === actor.access.managerId);
    if (actor.access) {
      if (!isSelfOrManager && !isOrgWide(actor) && !actor.access.teamUserIds.includes(user.id)) {
        throw new ForbiddenException('You may only view members of your own team');
      }
    } else if (actor.role === UserRole.MANAGER && user.managerId !== actor.userId && user.id !== actor.userId) {
      throw new ForbiddenException('You may only view members of your own team');
    }

    return this.sanitize(user);
  }

  private async findManageable(actor: AuthenticatedUser, id: string) {
    if (!actor.access && !PRIVILEGED_ROLES.includes(actor.role)) {
      throw new ForbiddenException('Only Admins or Super Admins can change account status');
    }

    const target = await this.findOne(actor, id);
    if (target.isDeleted) {
      throw new NotFoundException('User not found');
    }
    if (target.id === actor.userId) {
      throw new ForbiddenException('You cannot change the status of your own account');
    }
    if (actor.access) assertCanManageLegacy(actor, target);
    return target;
  }

  /**
   * Deactivating goes through PeopleService for signed-in people: their open
   * leads are shared round-robin across their manager's team and their
   * direct reports move up to their manager (needs `users.move`).
   */
  async deactivate(actor: AuthenticatedUser, id: string): Promise<Omit<User, 'passwordHash'>> {
    const target = await this.findManageable(actor, id);
    if (!target.isActive) {
      throw new ConflictException('User is already deactivated');
    }
    if (actor.access && actor.role !== UserRole.SUPER_ADMIN) {
      await this.people.deactivate(actor, id, { leadsMode: 'ROUND_ROBIN_TEAM' });
      return this.sanitize(await this.prisma.user.findUniqueOrThrow({ where: { id } }));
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
    if (actor.access && actor.role !== UserRole.SUPER_ADMIN) {
      await this.people.reactivate(actor, id);
      return this.sanitize(await this.prisma.user.findUniqueOrThrow({ where: { id } }));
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
