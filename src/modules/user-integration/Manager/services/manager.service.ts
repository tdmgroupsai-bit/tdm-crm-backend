import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { Prisma, User, UserRole, VerificationTokenType } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { MailService } from '../../../mail/mail.service';
import { VerificationService } from '../../../verification/verification.service';
import { LeadsService } from '../../../lead-ingestion/services/leads.service';
import { UserDeletionService } from '../../../../common/services/user-deletion.service';
import { DeleteUserDto } from '../../SuperAdmin/dto/delete-user.dto';
import { CreateTeamMemberDto } from '../dto/create-team-member.dto';
import { UpdateTeamMemberDto } from '../dto/update-team-member.dto';
import { TeamMemberQueryDto } from '../dto/team-member-query.dto';
import { TeamMemberResponseDto } from '../dto/team-response-dto';
import { PeopleService } from '../../../people/services/people.service';
import {
  assertCanManageLegacy,
  defaultManagerId,
  designationIdForLegacyRole,
  legacyTeamWhere,
} from '../../common/legacy-accounts';

// Roles a manager is allowed to create/see/manage under this module.
const MANAGEABLE_ROLES: UserRole[] = [UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES];
const SALT_ROUNDS = 12;

type UserWithProjectAssignments = Prisma.UserGetPayload<{
  include: { projectAssignments: { include: { project: true } } };
}>;

@Injectable()
export class ManagerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly leadsService: LeadsService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly verificationService: VerificationService,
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

  /**
   * Adds an SE (whatever sales role is asked for) under `managerId` — someone
   * in the caller's team — or the caller, through PeopleService (designation
   * check, hierarchy rebuild, notifications up the chain, invite email).
   */
  async createTeamMember(actor: AuthenticatedUser, dto: CreateTeamMemberDto): Promise<TeamMemberResponseDto> {
    if (actor.access) {
      const created = await this.people.create(actor, {
        email: dto.email,
        password: dto.password,
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
        designationId: await designationIdForLegacyRole(this.prisma, actor.organizationId, dto.role),
        managerId: await defaultManagerId(this.prisma, actor, dto.managerId),
        projectIds: dto.projectIds,
      });
      const fullUser = await this.prisma.user.findUniqueOrThrow({
        where: { id: created.id },
        include: { projectAssignments: { include: { project: true } } },
      });
      return { ...this.toTeamMemberResponse(fullUser), emailDelivery: created.emailDelivery };
    }

    const existing = await this.prisma.user.findUnique({
      where: { organizationId_email: { organizationId: actor.organizationId, email: dto.email } },
    });
    if (existing) {
      throw new ConflictException('A user with this email already exists in your organization');
    }

    if (dto.projectIds?.length) {
      await this.assertProjectsBelongToOrg(actor.organizationId, dto.projectIds);
    }

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const user = await this.prisma.user.create({
      data: {
        organizationId: actor.organizationId,
        email: dto.email,
        passwordHash,
        firstName: dto.firstName,
        lastName: dto.lastName,
        phone: dto.phone,
        role: dto.role,
        managerId: actor.userId,
        createdById: actor.userId,
        isVerified: false,
        isTemporaryPassword: true,
      },
    });

    if (dto.projectIds?.length) {
      await this.prisma.projectManager.createMany({
        data: dto.projectIds.map((projectId) => ({
          projectId,
          managerId: user.id,
          assignedById: actor.userId,
        })),
        skipDuplicates: true,
      });
    }

    // createMany() above doesn't return the created rows, and the plain
    // `user` object has no relations loaded — re-fetch with
    // projectAssignments (+ the underlying project) included so the
    // response reflects what was actually categorized, even when
    // projectIds was empty (returns an empty array in that case).
    const fullUser = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      include: {
        projectAssignments: {
          include: { project: true },
        },
      },
    });

    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: actor.organizationId } });
    // The member row is already committed — a failed invite email is reported
    // as a warning on the response rather than thrown, so the caller doesn't
    // retry and create a duplicate.
    const token = await this.verificationService.issueToken(user.id, VerificationTokenType.USER_VERIFY);
    const emailDelivery = await this.mailService.attempt(() =>
      this.mailService.sendTeamMemberInvite({
        to: user.email,
        name: user.firstName,
        orgName: organization.name,
        roleLabel: dto.role,
        tempPassword: dto.password,
        verifyUrl: this.buildVerifyUrl(token),
      }),
    );

    return { ...this.toTeamMemberResponse(fullUser), emailDelivery };
  }

  /** Resends a fresh 24h verification link to a team member who hasn't verified yet. */
  async resendVerification(actor: AuthenticatedUser, id: string): Promise<{ success: boolean }> {
    const member = await this.assertOwnsTeamMember(actor, id);
    if (member.isVerified) {
      throw new ConflictException('This team member has already verified their account');
    }

    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: actor.organizationId } });
    const token = await this.verificationService.issueToken(member.id, VerificationTokenType.USER_VERIFY);
    await this.mailService.sendVerificationReminder({
      to: member.email,
      name: member.firstName,
      orgName: organization.name,
      verifyUrl: this.buildVerifyUrl(token),
      origin: 'organization',
    });

    return { success: true };
  }

  /** Sales executives (SSE / SE) anywhere below the caller — the whole org for the MD / a system admin. */
  async findTeamMembers(actor: AuthenticatedUser, query: TeamMemberQueryDto) {
    const where: Prisma.UserWhereInput = {
      organizationId: actor.organizationId,
      ...legacyTeamWhere(actor),
      role: { in: MANAGEABLE_ROLES },
      isDeleted: false,
    };

    if (query.role) where.role = query.role;
    if (query.isActive !== undefined) where.isActive = query.isActive;
    if (query.projectId) {
      where.projectAssignments = { some: { projectId: query.projectId } };
    }

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;

    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.user.count({ where }),
    ]);

    return { items: items.map(({ passwordHash, ...rest }) => rest), total, page, pageSize };
  }

  async findOneTeamMember(actor: AuthenticatedUser, id: string): Promise<User> {
    return this.assertOwnsTeamMember(actor, id);
  }

  /**
   * Name and phone are edited here; switching `isActive` goes through
   * PeopleService for signed-in people (needs `users.move`; deactivating
   * shares their open leads round-robin across their manager's team).
   */
  async updateTeamMember(actor: AuthenticatedUser, id: string, dto: UpdateTeamMemberDto): Promise<User> {
    const member = await this.assertOwnsTeamMember(actor, id);
    const togglesActive = dto.isActive !== undefined && dto.isActive !== member.isActive && !!actor.access;

    const updated = await this.prisma.user.update({
      where: { id },
      data: {
        ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
        ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
        ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
        ...(dto.isActive !== undefined && !togglesActive ? { isActive: dto.isActive } : {}),
      },
    });
    if (!togglesActive) return updated;

    if (dto.isActive) await this.people.reactivate(actor, id);
    else await this.people.deactivate(actor, id, { leadsMode: 'ROUND_ROBIN_TEAM' });
    return this.prisma.user.findUniqueOrThrow({ where: { id } });
  }

  async assignToProject(actor: AuthenticatedUser, teamMemberId: string, projectId: string) {
    await this.assertOwnsTeamMember(actor, teamMemberId);
    await this.assertProjectsBelongToOrg(actor.organizationId, [projectId]);

    // Reuses the ProjectManager join table (originally modeled for
    // manager<->project links) to record any team member's project
    // categorization, keyed on the same [projectId, managerId] unique pair.
    return this.prisma.projectManager.upsert({
      where: { projectId_managerId: { projectId, managerId: teamMemberId } },
      create: { projectId, managerId: teamMemberId, assignedById: actor.userId },
      update: { assignedById: actor.userId, assignedAt: new Date() },
    });
  }

  async assignLeadToTeamMember(actor: AuthenticatedUser, leadId: string, teamMemberId: string) {
    // Ownership check: the target must be one of this manager's own team
    // members, not just any user in the org.
    await this.assertOwnsTeamMember(actor, teamMemberId);

    // Delegates to the existing LeadsService so there is a single source
    // of truth for lead-assignment side effects (status transition +
    // activity log entry), rather than duplicating that logic here.
    return this.leadsService.assign(actor, leadId, teamMemberId);
  }

  /**
   * The org's other active Managers, names only — the one thing a Manager
   * may do across teams is hand a lead over to another Manager, so this is
   * all they get to see of the other teams.
   */
  async findPeerManagers(actor: AuthenticatedUser) {
    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        role: UserRole.MANAGER,
        isActive: true,
        isDeleted: false,
        id: { not: actor.userId },
      },
      select: { id: true, firstName: true, lastName: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
  }

  /** What deleting this team member would hand over, and which teammates can take it. */
  async getTeamMemberDeletionImpact(actor: AuthenticatedUser, id: string) {
    await this.assertOwnsTeamMember(actor, id);
    const member = await this.userDeletionService.getDeletableUser(actor, id);
    return this.userDeletionService.getImpact(actor, member);
  }

  async deleteTeamMember(actor: AuthenticatedUser, id: string, dto: DeleteUserDto) {
    await this.assertOwnsTeamMember(actor, id);
    const member = await this.userDeletionService.getDeletableUser(actor, id);
    await this.userDeletionService.deleteUser(actor, member, dto);
    return { message: 'Team member deleted successfully', id };
  }

  /** A sales executive strictly below the caller (anyone for the MD / a system admin). */
  private async assertOwnsTeamMember(actor: AuthenticatedUser, teamMemberId: string): Promise<User> {
    const user = await this.prisma.user.findFirst({
      where: {
        id: teamMemberId,
        organizationId: actor.organizationId,
        ...legacyTeamWhere(actor),
        role: { in: MANAGEABLE_ROLES },
        isDeleted: false,
      },
    });

    if (!user) {
      throw new NotFoundException('Team member not found under your management');
    }
    if (actor.access) assertCanManageLegacy(actor, user, 'a team member');

    return user;
  }

  private async assertProjectsBelongToOrg(organizationId: string, projectIds: string[]): Promise<void> {
    const count = await this.prisma.project.count({
      where: { id: { in: projectIds }, organizationId },
    });

    if (count !== projectIds.length) {
      throw new BadRequestException('One or more projectIds do not belong to your organization');
    }
  }

  // Maps a Prisma User (with projectAssignments included) to the
  // outward-facing response shape, renaming ProjectManager.managerId to
  // userId for API consumers — the DB column and Prisma field name stay
  // `managerId`; this is presentation-only, applied at response time.
  private toTeamMemberResponse(user: UserWithProjectAssignments): TeamMemberResponseDto {
    const { projectAssignments, passwordHash, ...rest } = user;

    return {
      ...rest,
      projectAssignments: projectAssignments.map((pm) => ({
        id: pm.id,
        projectId: pm.projectId,
        userId: pm.managerId,
        assignedById: pm.assignedById,
        assignedAt: pm.assignedAt,
        project: pm.project,
      })),
    };
  }
}