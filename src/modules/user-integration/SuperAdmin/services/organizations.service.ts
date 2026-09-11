import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { OrganizationStatus, Prisma, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { CreateOrganizationDto } from '../dto/organisations.dto';
import { UpdateOrganizationDto } from '../dto/update-organization.dto';
import { SuspendOrganizationDto } from '../dto/suspend-organization.dto';
import { ReactivateOrganizationDto } from '../dto/reactivate-organization.dto';
import { ListOrganizationsQueryDto } from '../dto/list-organizations-query.dto';
import { CreateOrgAdminDto } from '../dto/create-org-admin.dto';

const SALT_ROUNDS = 12;

@Injectable()
export class OrganizationsService {
  constructor(private readonly prisma: PrismaService) {}

  private assertSuperAdmin(actor: AuthenticatedUser) {
    if (actor.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only a Super Admin can manage organizations');
    }
  }

  private async generateUniqueSlug(name: string): Promise<string> {
    const base = name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '');

    let slug = base;
    let suffix = 1;

    while (await this.prisma.organization.findUnique({ where: { slug } })) {
      suffix += 1;
      slug = `${base}-${suffix}`;
    }

    return slug;
  }

  async createOrganization(actor: AuthenticatedUser, dto: CreateOrganizationDto) {
    this.assertSuperAdmin(actor);

    const existingByEmail = await this.prisma.organization.findFirst({
      where: { contactEmail: dto.contactEmail },
    });
    if (existingByEmail) {
      throw new ConflictException('An organization with this contact email already exists');
    }

    const slug = await this.generateUniqueSlug(dto.name);

    // Admin is optional at creation time — hash the password only if one was provided
    const adminPasswordHash = dto.admin ? await bcrypt.hash(dto.admin.adminPassword, SALT_ROUNDS) : null;

    const organization = await this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: {
          name: dto.name,
          slug,
          contactEmail: dto.contactEmail,
          contactPhone: dto.contactPhone,
          address: dto.address,
          gstNumber: dto.gstNumber,
          plan: dto.plan,
          maxUsers: dto.maxUsers,
          maxLeadsPerMonth: dto.maxLeadsPerMonth,
        },
      });

      await tx.organizationAuditLog.create({
        data: {
          action: 'ORG_CREATED',
          organizationId: org.id,
          performedById: actor.userId,
        },
      });

      // Only create an Admin if the caller actually provided one
      if (dto.admin && adminPasswordHash) {
        const admin = await tx.user.create({
          data: {
            organizationId: org.id,
            email: dto.admin.adminEmail,
            passwordHash: adminPasswordHash,
            firstName: dto.admin.adminFirstName,
            lastName: dto.admin.adminLastName,
            role: UserRole.ADMIN,
            createdById: actor.userId,
          },
        });

        await tx.userAuditLog.create({
          data: {
            action: 'ADMIN_CREATED',
            performedById: actor.userId,
            targetUserId: admin.id,
          },
        });
      }

      return org;
    });

    return organization;
  }

  // Adds an Admin to an organization. Not restricted to "first" admin only —
  // an org can have as many Admins as needed, added at any time.
  async addAdmin(actor: AuthenticatedUser, organizationId: string, dto: CreateOrgAdminDto) {
    this.assertSuperAdmin(actor);

    const organization = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const existingEmail = await this.prisma.user.findUnique({
      where: {
        organizationId_email: { organizationId, email: dto.adminEmail },
      },
    });
    if (existingEmail) {
      throw new ConflictException('A user with this email already exists in this organization');
    }

    const passwordHash = await bcrypt.hash(dto.adminPassword, SALT_ROUNDS);

    const admin = await this.prisma.$transaction(async (tx) => {
      const newAdmin = await tx.user.create({
        data: {
          organizationId,
          email: dto.adminEmail,
          passwordHash,
          firstName: dto.adminFirstName,
          lastName: dto.adminLastName,
          role: UserRole.ADMIN,
          createdById: actor.userId,
        },
      });

      await tx.userAuditLog.create({
        data: {
          action: 'ADMIN_CREATED',
          performedById: actor.userId,
          targetUserId: newAdmin.id,
        },
      });

      return newAdmin;
    });

    return admin;
  }

  async findAll(actor: AuthenticatedUser, query: ListOrganizationsQueryDto) {
    this.assertSuperAdmin(actor);

    const where: Prisma.OrganizationWhereInput = {};

    if (query.status) {
      where.status = query.status;
    }
    if (query.plan) {
      where.plan = query.plan;
    }
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { contactEmail: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    return this.prisma.organization.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    this.assertSuperAdmin(actor);

    const organization = await this.prisma.organization.findUnique({ where: { id } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    return organization;
  }

  async updateOrganization(actor: AuthenticatedUser, id: string, dto: UpdateOrganizationDto) {
    this.assertSuperAdmin(actor);

    const organization = await this.prisma.organization.findUnique({ where: { id } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.update({
        where: { id },
        data: {
          name: dto.name,
          contactEmail: dto.contactEmail,
          contactPhone: dto.contactPhone,
          address: dto.address,
          gstNumber: dto.gstNumber,
          plan: dto.plan,
          maxUsers: dto.maxUsers,
          maxLeadsPerMonth: dto.maxLeadsPerMonth,
        },
      });

      await tx.organizationAuditLog.create({
        data: {
          action: 'ORG_UPDATED',
          organizationId: id,
          performedById: actor.userId,
        },
      });

      return org;
    });

    return updated;
  }

  async suspendOrganization(actor: AuthenticatedUser, id: string, dto: SuspendOrganizationDto) {
    this.assertSuperAdmin(actor);

    if (id === actor.organizationId) {
      throw new ForbiddenException('Cannot suspend the organization your own account belongs to');
    }

    const organization = await this.prisma.organization.findUnique({ where: { id } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }
    if (organization.status === OrganizationStatus.SUSPENDED) {
      throw new ConflictException('Organization is already suspended');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.update({
        where: { id },
        data: {
          status: OrganizationStatus.SUSPENDED,
          suspendedAt: new Date(),
          suspendedReason: dto.reason,
        },
      });

      await tx.user.updateMany({
        where: { organizationId: id, isDeleted: false },
        data: { isActive: false },
      });

      await tx.organizationAuditLog.create({
        data: {
          action: 'ORG_SUSPENDED',
          organizationId: id,
          performedById: actor.userId,
          reason: dto.reason,
        },
      });

      return org;
    });

    return result;
  }

  async reactivateOrganization(actor: AuthenticatedUser, id: string, dto: ReactivateOrganizationDto) {
    this.assertSuperAdmin(actor);

    const organization = await this.prisma.organization.findUnique({ where: { id } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }
    if (organization.status !== OrganizationStatus.SUSPENDED) {
      throw new ConflictException('Organization is not currently suspended');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.update({
        where: { id },
        data: {
          status: OrganizationStatus.ACTIVE,
          suspendedAt: null,
          suspendedReason: null,
        },
      });

      await tx.organizationAuditLog.create({
        data: {
          action: 'ORG_REACTIVATED',
          organizationId: id,
          performedById: actor.userId,
          reason: dto.reason,
        },
      });

      return org;
    });

    return result;
  }

  async archiveOrganization(actor: AuthenticatedUser, id: string) {
    this.assertSuperAdmin(actor);

    if (id === actor.organizationId) {
      throw new ForbiddenException('Cannot archive the organization your own account belongs to');
    }

    const organization = await this.prisma.organization.findUnique({ where: { id } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }
    if (organization.status === OrganizationStatus.ARCHIVED) {
      throw new ConflictException('Organization is already archived');
    }
    if (organization.isDemo) {
      throw new ForbiddenException('The demo organization cannot be archived');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.update({
        where: { id },
        data: { status: OrganizationStatus.ARCHIVED },
      });

      await tx.user.updateMany({
        where: { organizationId: id, isDeleted: false },
        data: { isActive: false },
      });

      await tx.organizationAuditLog.create({
        data: {
          action: 'ORG_ARCHIVED',
          organizationId: id,
          performedById: actor.userId,
        },
      });

      return org;
    });

    return result;
  }
}
