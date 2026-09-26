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
  activeLeadCount: number;
}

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

    const isSelf = employee.id === actor.userId;
const isPrivilegedViewer: boolean = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;

    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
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

  async getTeamSummary(actor: AuthenticatedUser): Promise<TeamMemberSummary[]> {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can request a team summary');
    }

    const directReports = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, managerId: actor.userId, isActive: true },
    });

    const results: TeamMemberSummary[] = [];

    for (const member of directReports) {
      const activeLeadCount = await this.prisma.lead.count({
        where: {
          organizationId: actor.organizationId,
          assignedToId: member.id,
          status: { in: [LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS] },
        },
      });

      results.push({
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        activeLeadCount,
      });
    }

    return results;
  }

  async getProfile(actor: AuthenticatedUser, employeeId: string): Promise<EmployeeProfile> {
    const employee = await this.prisma.user.findUnique({
      where: { id: employeeId },
      include: { manager: { select: { firstName: true, lastName: true } } },
    });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    const isSelf = employee.id === actor.userId;
    const isPrivilegedViewer = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;

    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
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
   * leave history, this month's target, project assignments, direct reports
   * and tasks. Attendance and day-by-day activity are date-range driven, so
   * they stay on their own endpoints (GET /attendance/:id, GET
   * /activities/report). Same access rule as getProfile, which enforces it.
   */
  async getOverview(actor: AuthenticatedUser, employeeId: string) {
    const profile = await this.getProfile(actor, employeeId);

    const [leads, leaveRequests, target, projectManagerLinks, projectPresalesLinks, directReports, tasks] =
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
        this.targetsService.getProgressForEmployee(employeeId, profile.fullName, actor.organizationId),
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
      target,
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

  async setEmployeeCode(actor: AuthenticatedUser, employeeId: string, dto: UpdateEmployeeCodeDto): Promise<EmployeeProfile> {
    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);

    const employee = await this.prisma.user.findFirst({
      where: {
        id: employeeId,
        organizationId: actor.organizationId,
        ...(isPrivileged ? {} : { managerId: actor.userId }),
      },
    });

    if (!employee) {
      if (!isPrivileged && actor.role !== UserRole.MANAGER) {
        throw new ForbiddenException('Only Managers or Admins can set an employee code');
      }
      throw new NotFoundException('Employee not found under your management');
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
   * Single combined view for a Manager: today's attendance status, active
   * lead snapshot, and current-month target progress per direct report —
   * so a Manager doesn't have to open three separate screens per person.
   */
  async getTeamRollup(actor: AuthenticatedUser) {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can request a team rollup');
    }

    const [attendanceToday, targetProgress, directReports] = await Promise.all([
      this.attendanceService.getTeamAttendanceForDate(actor),
      this.targetsService.getTeamProgress(actor),
      this.prisma.user.findMany({
        where: { organizationId: actor.organizationId, managerId: actor.userId, isActive: true },
      }),
    ]);

    const attendanceByUser = new Map(attendanceToday.map((a) => [a.userId, a]));
    const targetByUser = new Map(targetProgress.map((t) => [t.userId, t]));

    const rollup = [];
    for (const member of directReports) {
      const leadsByStatus = await this.prisma.lead.groupBy({
        by: ['status'],
        where: { assignedToId: member.id, organizationId: actor.organizationId },
        _count: { _all: true },
      });
      const statusBreakdown = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<LeadStatus, number>;
      for (const row of leadsByStatus as { status: LeadStatus; _count: { _all: number } }[]) {
        statusBreakdown[row.status] = row._count._all;
      }

      rollup.push({
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        attendanceToday: attendanceByUser.get(member.id)?.status ?? null,
        leadSnapshot: {
          inProgress: statusBreakdown[LeadStatus.IN_PROGRESS],
          converted: statusBreakdown[LeadStatus.CONVERTED],
          lost: statusBreakdown[LeadStatus.LOST],
          statusBreakdown,
        },
        target: targetByUser.get(member.id) ?? null,
      });
    }

    return rollup;
  }
}
