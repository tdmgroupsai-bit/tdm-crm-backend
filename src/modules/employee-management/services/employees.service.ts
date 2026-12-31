import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { LeadStatus, NotificationType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { stripDeletedMarker } from '../../../common/services/user-deletion.service';
import { EmailDeliveryStatus } from '../../mail/mail.service';
import { EmailChangeService } from '../../verification/email-change.service';
import { AttendanceService } from './attendance.service';
import { TargetsService } from './targets.service';
import { hasPermission } from '../../../common/access/access.util';
import { HIERARCHY_MEMBERS_WHERE, oversees, teamMembersWhere } from '../utils/team-scope.util';
import { UpdateProfileDto, UpdateEmployeeCodeDto, ChangeEmailDto, ChangePasswordDto } from '../dto/update-profile.dto';

const SALT_ROUNDS = 12;

interface EmployeeSummary {
  userId: string;
  fullName: string;
  role: UserRole;
  activeWorkload: number;
  totalConversions: number;
  statusBreakdown: Record<LeadStatus, number>;
}

interface TeamMemberSummary {
  userId: string;
  fullName: string;
  role: UserRole;
  managerId: string | null;
  designationName: string | null;
  activeLeadCount: number;
}

/** Who appears in team summaries and rollups. */
const TEAM_MEMBER_FIELDS = {
  id: true,
  firstName: true,
  lastName: true,
  role: true,
  managerId: true,
  designation: { select: { code: true, name: true, level: true } },
} as const;

interface EmployeeProfile {
  userId: string;
  fullName: string;
  email: string;
  role: UserRole;
  phone: string | null;
  employeeCode: string | null;
  photoUrl: string | null;
  joiningDate: Date;
  isActive: boolean;
  isVerified: boolean;
  isTemporaryPassword: boolean;
  managerId: string | null;
  managerName: string | null;
  /** Set once the account has been deleted — its history stays viewable to Admins. */
  deletedAt: Date | null;
}

const ALL_STATUSES: LeadStatus[] = [
  LeadStatus.NEW,
  LeadStatus.ASSIGNED,
  LeadStatus.IN_PROGRESS,
  LeadStatus.CONVERTED,
  LeadStatus.LOST,
];

@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
    private readonly targetsService: TargetsService,
    private readonly emailChangeService: EmailChangeService,
  ) {}

  async getSummary(actor: AuthenticatedUser, employeeId: string): Promise<EmployeeSummary> {
    const employee = await this.prisma.user.findUnique({ where: { id: employeeId } });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    // Yourself, anyone below you in the reporting tree, or anyone for the MD / a system admin.
    if (employee.id !== actor.userId && !oversees(actor, employee)) {
      throw new ForbiddenException('You do not have permission to view this employee summary');
    }

    const leadsByStatus = await this.prisma.lead.groupBy({
      by: ['status'],
      where: { assignedToId: employeeId, organizationId: actor.organizationId },
      _count: { _all: true },
    });

    const statusBreakdown = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<LeadStatus, number>;
    for (const row of leadsByStatus as { status: LeadStatus; _count: { _all: number } }[]) {
      statusBreakdown[row.status] = row._count._all;
    }

    return {
      userId: employee.id,
      fullName: `${employee.firstName} ${employee.lastName}`,
      role: employee.role,
      activeWorkload: statusBreakdown[LeadStatus.IN_PROGRESS],
      totalConversions: statusBreakdown[LeadStatus.CONVERTED],
      statusBreakdown,
    };
  }

  /**
   * Active lead workload for everyone below the caller at any depth (the
   * whole hierarchy for the MD / a system admin). Empty for someone with
   * nobody under them.
   */
  async getTeamSummary(actor: AuthenticatedUser): Promise<TeamMemberSummary[]> {
    const members = await this.teamMembers(actor);
    const counts = await this.prisma.lead.groupBy({
      by: ['assignedToId'],
      where: {
        organizationId: actor.organizationId,
        assignedToId: { in: members.map((m) => m.id) },
        status: { in: [LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS] },
      },
      _count: { _all: true },
    });
    const countByUser = new Map(
      (counts as { assignedToId: string | null; _count: { _all: number } }[]).map((c) => [c.assignedToId, c._count._all]),
    );

    return members.map((member) => ({
      userId: member.id,
      fullName: `${member.firstName} ${member.lastName}`,
      role: member.role,
      managerId: member.managerId,
      designationName: member.designation?.name ?? null,
      activeLeadCount: countByUser.get(member.id) ?? 0,
    }));
  }

  /** Active people below the caller (whole hierarchy for org-wide callers), MD and admins excluded. */
  private teamMembers(actor: AuthenticatedUser) {
    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        AND: [teamMembersWhere(actor), HIERARCHY_MEMBERS_WHERE],
      },
      select: TEAM_MEMBER_FIELDS,
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
  }

  async getProfile(actor: AuthenticatedUser, employeeId: string): Promise<EmployeeProfile> {
    const employee = await this.prisma.user.findUnique({
      where: { id: employeeId },
      include: { manager: { select: { firstName: true, lastName: true } } },
    });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    if (employee.id !== actor.userId && !oversees(actor, employee)) {
      throw new ForbiddenException('You do not have permission to view this employee profile');
    }

    return {
      userId: employee.id,
      fullName: `${employee.firstName} ${employee.lastName}`,
      email: stripDeletedMarker(employee.email),
      role: employee.role,
      phone: employee.phone,
      employeeCode: employee.employeeCode && stripDeletedMarker(employee.employeeCode),
      photoUrl: employee.photoUrl,
      joiningDate: employee.createdAt,
      isActive: employee.isActive,
      isVerified: employee.isVerified,
      isTemporaryPassword: employee.isTemporaryPassword,
      managerId: employee.managerId,
      managerName: employee.manager ? `${employee.manager.firstName} ${employee.manager.lastName}` : null,
      deletedAt: employee.isDeleted ? employee.deletedAt : null,
    };
  }

  /**
   * Everything about one employee in a single payload, for the Admin's user
   * detail page: profile, lead pipeline plus the assigned leads themselves,
   * leave history, this month's targets, project assignments, direct reports
   * and tasks. Attendance and day-by-day activity are date-range driven, so
   * they stay on their own endpoints (GET /attendance/:id, GET
   * /activities/report). Same access rule as getProfile, which enforces it.
   */
  async getOverview(actor: AuthenticatedUser, employeeId: string) {
    const profile = await this.getProfile(actor, employeeId);

    const [leads, leaveRequests, targets, projectManagerLinks, projectPresalesLinks, directReports, tasks] =
      await Promise.all([
        this.prisma.lead.findMany({
          where: { organizationId: actor.organizationId, assignedToId: employeeId },
          select: {
            id: true,
            leadNumber: true,
            fullName: true,
            phone: true,
            email: true,
            source: true,
            status: true,
            progressStage: true,
            progressStageNote: true,
            leadTemperature: true,
            lastContactedAt: true,
            nextFollowUpAt: true,
            visitStatus: true,
            bookingStatus: true,
            bookingValue: true,
            assignedAt: true,
            createdAt: true,
            updatedAt: true,
            project: { select: { id: true, name: true } },
          },
          orderBy: { updatedAt: 'desc' },
        }),
        this.prisma.leaveRequest.findMany({
          where: { userId: employeeId, organizationId: actor.organizationId },
          include: { reviewedBy: { select: { id: true, firstName: true, lastName: true } } },
          orderBy: { startDate: 'desc' },
        }),
        this.targetsService.listForEmployee(actor.organizationId, employeeId),
        this.prisma.projectManager.findMany({
          where: { managerId: employeeId },
          include: { project: { select: { id: true, name: true, location: true, isActive: true } } },
        }),
        this.prisma.projectPresales.findMany({
          where: { presalesId: employeeId },
          include: { project: { select: { id: true, name: true, location: true, isActive: true } } },
        }),
        this.prisma.user.findMany({
          where: { organizationId: actor.organizationId, managerId: employeeId, isDeleted: false },
          select: { id: true, firstName: true, lastName: true, email: true, role: true, isActive: true },
          orderBy: { firstName: 'asc' },
        }),
        this.prisma.task.findMany({
          where: { userId: employeeId, organizationId: actor.organizationId },
          select: {
            id: true,
            title: true,
            taskType: true,
            priority: true,
            status: true,
            dueAt: true,
            completedAt: true,
            createdAt: true,
            lead: { select: { id: true, fullName: true } },
          },
          orderBy: [{ status: 'asc' }, { dueAt: 'asc' }],
          take: 200,
        }),
      ]);

    const statusBreakdown = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<LeadStatus, number>;
    for (const lead of leads) {
      statusBreakdown[lead.status] += 1;
    }
    const now = new Date();
    const openStatuses: LeadStatus[] = [LeadStatus.NEW, LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS];

    const projects = new Map<string, { id: string; name: string; location: string | null; isActive: boolean; assignedAs: string[] }>();
    for (const link of projectManagerLinks) {
      projects.set(link.project.id, { ...link.project, assignedAs: ['Team'] });
    }
    for (const link of projectPresalesLinks) {
      const existing = projects.get(link.project.id);
      if (existing) existing.assignedAs.push('Presales allocation');
      else projects.set(link.project.id, { ...link.project, assignedAs: ['Presales allocation'] });
    }

    return {
      profile,
      leadSummary: {
        total: leads.length,
        activeWorkload: statusBreakdown[LeadStatus.IN_PROGRESS],
        conversions: statusBreakdown[LeadStatus.CONVERTED],
        overdueFollowUps: leads.filter(
          (l) => l.nextFollowUpAt && l.nextFollowUpAt < now && openStatuses.includes(l.status),
        ).length,
        statusBreakdown,
      },
      leads,
      leaveRequests,
      targets,
      projects: [...projects.values()],
      directReports,
      tasks,
    };
  }

  async updateMyProfile(actor: AuthenticatedUser, dto: UpdateProfileDto): Promise<EmployeeProfile> {
    await this.prisma.user.update({
      where: { id: actor.userId },
      data: {
        ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
        ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
        ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
        ...(dto.photoUrl !== undefined ? { photoUrl: dto.photoUrl } : {}),
      },
    });

    await this.prisma.notification.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        type: NotificationType.GENERIC,
        title: 'Profile updated',
        message: 'Your profile details were updated.',
      },
    });

    return this.getProfile(actor, actor.userId);
  }

  /**
   * Switches the login email and sends a verification link to the new address;
   * the account shows as unverified until it is clicked. Re-submitting the
   * current address while still unverified just resends the link.
   */
  async changeEmail(
    actor: AuthenticatedUser,
    dto: ChangeEmailDto,
  ): Promise<EmployeeProfile & { emailDelivery: EmailDeliveryStatus }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });

    const passwordMatches = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    if (dto.newEmail === user.email.toLowerCase() && user.isVerified) {
      throw new BadRequestException('This is already your verified email address');
    }

    const existing = await this.prisma.user.findUnique({
      where: { organizationId_email: { organizationId: actor.organizationId, email: dto.newEmail } },
    });
    if (existing && existing.id !== actor.userId) {
      throw new ConflictException('A user with this email already exists in your organization');
    }

    const { emailDelivery } = await this.emailChangeService.changeEmail(actor.userId, dto.newEmail);

    await this.prisma.notification.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        type: NotificationType.GENERIC,
        title: 'Email updated',
        message: `Your login email was changed to ${dto.newEmail}. Verify it using the link sent there before your next sign-in.`,
      },
    });

    return { ...(await this.getProfile(actor, actor.userId)), emailDelivery };
  }

  async changePassword(actor: AuthenticatedUser, dto: ChangePasswordDto): Promise<{ success: boolean }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });

    const passwordMatches = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, SALT_ROUNDS);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: actor.userId },
        data: { passwordHash, isTemporaryPassword: false },
      }),
      this.prisma.notification.create({
        data: {
          organizationId: actor.organizationId,
          userId: actor.userId,
          type: NotificationType.GENERIC,
          title: 'Password changed',
          message: 'Your password was changed successfully.',
        },
      }),
    ]);

    return { success: true };
  }

  /** Needs `users.manage`, for someone strictly below the caller (anyone for the MD / a system admin). */
  async setEmployeeCode(actor: AuthenticatedUser, employeeId: string, dto: UpdateEmployeeCodeDto): Promise<EmployeeProfile> {
    if (!hasPermission(actor, 'users.manage')) {
      throw new ForbiddenException("You don't have permission to set employee codes");
    }

    const employee = await this.prisma.user.findFirst({
      where: { id: employeeId, organizationId: actor.organizationId },
    });

    if (!employee || !oversees(actor, employee)) {
      throw new NotFoundException('Employee not found in your team');
    }

    const clash = await this.prisma.user.findFirst({
      where: { organizationId: actor.organizationId, employeeCode: dto.employeeCode, NOT: { id: employeeId } },
    });
    if (clash) {
      throw new ConflictException('This employee code is already in use in your organization');
    }

    await this.prisma.user.update({ where: { id: employeeId }, data: { employeeCode: dto.employeeCode } });

    return this.getProfile(actor, employeeId);
  }

  /**
   * Single combined view of the caller's team (everyone below them at any
   * depth; the whole hierarchy for the MD / a system admin): today's
   * attendance status, active lead snapshot, and running target progress per
   * person — so a senior doesn't have to open three screens per person.
   */
  async getTeamRollup(actor: AuthenticatedUser) {
    const [attendanceToday, members] = await Promise.all([
      this.attendanceService.getTeamAttendanceForDate(actor),
      this.teamMembers(actor),
    ]);

    const attendanceByUser = new Map(attendanceToday.map((a) => [a.userId, a]));
    const memberIds = members.map((m) => m.id);
    const [targetsByUser, leadCounts] = await Promise.all([
      this.targetsService.listRunningToday(actor.organizationId, memberIds),
      this.prisma.lead.groupBy({
        by: ['assignedToId', 'status'],
        where: { assignedToId: { in: memberIds }, organizationId: actor.organizationId },
        _count: { _all: true },
      }),
    ]);
    const breakdownByUser = new Map<string, Record<LeadStatus, number>>();
    for (const row of leadCounts as { assignedToId: string | null; status: LeadStatus; _count: { _all: number } }[]) {
      if (!row.assignedToId) continue;
      const breakdown =
        breakdownByUser.get(row.assignedToId) ??
        (Object.fromEntries(ALL_STATUSES.map((st) => [st, 0])) as Record<LeadStatus, number>);
      breakdown[row.status] = row._count._all;
      breakdownByUser.set(row.assignedToId, breakdown);
    }

    const rollup = [];
    for (const member of members) {
      const statusBreakdown =
        breakdownByUser.get(member.id) ??
        (Object.fromEntries(ALL_STATUSES.map((st) => [st, 0])) as Record<LeadStatus, number>);

      rollup.push({
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        managerId: member.managerId,
        designationName: member.designation?.name ?? null,
        attendanceToday: attendanceByUser.get(member.id)?.status ?? null,
        leadSnapshot: {
          inProgress: statusBreakdown[LeadStatus.IN_PROGRESS],
          converted: statusBreakdown[LeadStatus.CONVERTED],
          lost: statusBreakdown[LeadStatus.LOST],
          statusBreakdown,
        },
        targets: targetsByUser.get(member.id) ?? [],
      });
    }

    return rollup;
  }
}
