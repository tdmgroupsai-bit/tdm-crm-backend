import {
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrganizationStatus, Prisma, UserRole, VerificationTokenType } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { EmailDeliveryStatus, MailService } from '../../../mail/mail.service';
import { VerificationService } from '../../../verification/verification.service';
import { CreateOrganizationDto } from '../dto/organisations.dto';
import { UpdateOrganizationDto } from '../dto/update-organization.dto';
import { SuspendOrganizationDto } from '../dto/suspend-organization.dto';
import { ReactivateOrganizationDto } from '../dto/reactivate-organization.dto';
import { ListOrganizationsQueryDto } from '../dto/list-organizations-query.dto';
import { CreateOrgAdminDto } from '../dto/create-org-admin.dto';
import { mdDesignationId, seedDefaultDesignations } from '../../../../common/access/designation-seed';
import { HierarchyService } from '../../../../common/access/hierarchy.service';
import { AccessService } from '../../../../common/access/access.service';

const SALT_ROUNDS = 12;

/**
 * A strong starting password for an invited admin when the caller (e.g. the AI
 * connector creating an org) didn't supply one. It is emailed to the admin as
 * their temporary password and never returned in any API response.
 */
function generateTempPassword(): string {
  return `Tdm-${crypto.randomBytes(9).toString('base64url')}7a`;
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly verificationService: VerificationService,
    private readonly hierarchy: HierarchyService,
    private readonly access: AccessService,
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

    // Every organization is created with its first admin, so the welcome +
    // verification email always has a recipient and the org can never come
    // into existence already verified. The org gets the 8 default
    // designations, and its first admin is the Managing Director and a
    // system admin (role stays ADMIN, the legacy value for MD).
    const adminPassword = dto.admin.adminPassword ?? generateTempPassword();
    const adminPasswordHash = await bcrypt.hash(adminPassword, SALT_ROUNDS);

    const { organization, admin } = await this.prisma.$transaction(async (tx) => {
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
          // Set explicitly rather than left to the schema default, so the org
          // stays pending until the admin created below clicks the link in
          // their verification email.
          isVerified: false,
        },
      });

      await tx.organizationAuditLog.create({
        data: {
          action: 'ORG_CREATED',
          organizationId: org.id,
          performedById: actor.userId,
        },
      });

      await seedDefaultDesignations(tx, org.id);
      const createdAdmin = await tx.user.create({
        data: {
          organizationId: org.id,
          email: dto.admin.adminEmail,
          passwordHash: adminPasswordHash,
          firstName: dto.admin.adminFirstName,
          lastName: dto.admin.adminLastName,
          role: UserRole.ADMIN,
          designationId: await mdDesignationId(tx, org.id),
          isSystemAdmin: true,
          createdById: actor.userId,
          isVerified: false,
          isTemporaryPassword: true,
        },
      });
      await this.hierarchy.rebuild(org.id, tx);

      await tx.userAuditLog.create({
        data: {
          action: 'ADMIN_CREATED',
          performedById: actor.userId,
          targetUserId: createdAdmin.id,
        },
      });

      return { organization: org, admin: createdAdmin };
    });

    // The org and admin are already committed above, so a failed invite email
    // is reported alongside the created record rather than thrown — retrying
    // the request would otherwise duplicate the organization. The caller shows
    // this warning and can fall back to "resend verification".
    const token = await this.verificationService.issueToken(
      admin.id,
      VerificationTokenType.ORG_ADMIN_VERIFY,
      organization.id,
    );
    const emailDelivery: EmailDeliveryStatus = await this.mailService.attempt(() =>
      this.mailService.sendOrgAdminInvite({
        to: admin.email,
        orgName: organization.name,
        adminName: admin.firstName,
        tempPassword: adminPassword,
        verifyUrl: this.buildVerifyUrl(token),
      }),
    );

    return { ...organization, emailDelivery };
  }

  // Adds an Admin to an organization. Not restricted to "first" admin only —
  // an org can have as many Admins as needed, added at any time. Each one is
  // a system admin (a company person who can change anything, not a rank in
  // the sales hierarchy). If the organization has no Managing Director yet
  // (e.g. the first admin was deleted), the new admin also becomes the MD.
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

    const adminPassword = dto.adminPassword ?? generateTempPassword();
    const passwordHash = await bcrypt.hash(adminPassword, SALT_ROUNDS);

    const admin = await this.prisma.$transaction(async (tx) => {
      const mdId = await mdDesignationId(tx, organizationId);
      const hasMd = await tx.user.count({
        where: { organizationId, designationId: mdId, isDeleted: false, isActive: true },
      });
      const newAdmin = await tx.user.create({
        data: {
          organizationId,
          email: dto.adminEmail,
          passwordHash,
          firstName: dto.adminFirstName,
          lastName: dto.adminLastName,
          role: UserRole.ADMIN,
          designationId: hasMd > 0 ? null : mdId,
          isSystemAdmin: true,
          createdById: actor.userId,
          isVerified: false,
          isTemporaryPassword: true,
        },
      });
      await this.hierarchy.rebuild(organizationId, tx);

      await tx.userAuditLog.create({
        data: {
          action: 'ADMIN_CREATED',
          performedById: actor.userId,
          targetUserId: newAdmin.id,
        },
      });

      return newAdmin;
    });
    this.access.invalidateOrganization(organizationId);

    const token = await this.verificationService.issueToken(admin.id, VerificationTokenType.ORG_ADMIN_VERIFY, organization.id);
    const emailDelivery = await this.mailService.attempt(() =>
      this.mailService.sendOrgAdminInvite({
        to: admin.email,
        orgName: organization.name,
        adminName: admin.firstName,
        tempPassword: adminPassword,
        verifyUrl: this.buildVerifyUrl(token),
      }),
    );

    return { ...admin, emailDelivery };
  }

  /** Resends a fresh 24h verification link to every not-yet-verified admin in this organization. */
  async resendAdminVerification(actor: AuthenticatedUser, organizationId: string) {
    this.assertSuperAdmin(actor);

    const organization = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const pendingAdmins = await this.prisma.user.findMany({
      where: { organizationId, role: UserRole.ADMIN, isDeleted: false, isVerified: false },
    });
    if (pendingAdmins.length === 0) {
      throw new ConflictException('There are no unverified admins in this organization');
    }

    for (const admin of pendingAdmins) {
      const token = await this.verificationService.issueToken(admin.id, VerificationTokenType.ORG_ADMIN_VERIFY, organization.id);
      await this.mailService.sendVerificationReminder({
        to: admin.email,
        name: admin.firstName,
        orgName: organization.name,
        verifyUrl: this.buildVerifyUrl(token),
        // Super Admin chasing an org admin — speaks as the platform.
        origin: 'platform',
      });
    }

    return { success: true };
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
