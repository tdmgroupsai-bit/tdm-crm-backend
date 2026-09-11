import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Prisma, User, UserRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { LeadsService } from '../../../lead-ingestion/services/leads.service';
import { CreateTeamMemberDto } from '../dto/create-team-member.dto';
import { UpdateTeamMemberDto } from '../dto/update-team-member.dto';
import { TeamMemberQueryDto } from '../dto/team-member-query.dto';
import { TeamMemberResponseDto } from '../dto/team-response-dto';

// Roles a manager is allowed to create/see/manage under this module.
const MANAGEABLE_ROLES: UserRole[] = [UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES];

type UserWithProjectAssignments = Prisma.UserGetPayload<{
  include: { projectAssignments: { include: { project: true } } };
}>;

@Injectable()
export class ManagerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly leadsService: LeadsService,
  ) {}

  async createTeamMember(actor: AuthenticatedUser, dto: CreateTeamMemberDto): Promise<TeamMemberResponseDto> {
    const existing = await this.prisma.user.findUnique({
      where: { organizationId_email: { organizationId: actor.organizationId, email: dto.email } },
    });
    if (existing) {
      throw new ConflictException('A user with this email already exists in your organization');
    }

    if (dto.projectIds?.length) {
      await this.assertProjectsBelongToOrg(actor.organizationId, dto.projectIds);
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        organizationId: actor.organizationId,
        email: dto.email,
        passwordHash,
        firstName: dto.firstName,
        lastName: dto.lastName,
        role: dto.role,
        managerId: actor.userId,
        createdById: actor.userId,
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

    return this.toTeamMemberResponse(fullUser);
  }

  async findTeamMembers(actor: AuthenticatedUser, query: TeamMemberQueryDto) {
    const where: Prisma.UserWhereInput = {
      organizationId: actor.organizationId,
      managerId: actor.userId,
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

    return { items, total, page, pageSize };
  }

  async findOneTeamMember(actor: AuthenticatedUser, id: string): Promise<User> {
    return this.assertOwnsTeamMember(actor, id);
  }

  async updateTeamMember(actor: AuthenticatedUser, id: string, dto: UpdateTeamMemberDto): Promise<User> {
    await this.assertOwnsTeamMember(actor, id);

    return this.prisma.user.update({
      where: { id },
      data: {
        ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
        ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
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

  private async assertOwnsTeamMember(actor: AuthenticatedUser, teamMemberId: string): Promise<User> {
    const user = await this.prisma.user.findFirst({
      where: {
        id: teamMemberId,
        organizationId: actor.organizationId,
        managerId: actor.userId,
        role: { in: MANAGEABLE_ROLES },
        isDeleted: false,
      },
    });

    if (!user) {
      throw new NotFoundException('Team member not found under your management');
    }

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