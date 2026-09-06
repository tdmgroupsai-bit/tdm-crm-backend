import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { User, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CreateUserDto } from '../dto/create-user.dto';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';

const SALT_ROUNDS = 12;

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
  constructor(private readonly prisma: PrismaService) {}

  private sanitize(user: User): Omit<User, 'passwordHash'> {
    const { passwordHash, ...rest } = user;
    return rest;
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
        role: dto.role,
        createdById: actor.userId,
        managerId,
      },
    });

    return this.sanitize(created);
  }

  async findAll(actor: AuthenticatedUser): Promise<Omit<User, 'passwordHash'>[]> {
    const where =
      actor.role === UserRole.MANAGER
        ? { organizationId: actor.organizationId, managerId: actor.userId }
        : { organizationId: actor.organizationId };

    const users = await this.prisma.user.findMany({ where, orderBy: { createdAt: 'desc' } });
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

  async deactivate(actor: AuthenticatedUser, id: string): Promise<Omit<User, 'passwordHash'>> {
    const target = await this.findOne(actor, id);

    if (!([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Admins or Super Admins can deactivate users');
    }

    const updated = await this.prisma.user.update({
      where: { id: target.id },
      data: { isActive: false },
    });

    return this.sanitize(updated);
  }
}
