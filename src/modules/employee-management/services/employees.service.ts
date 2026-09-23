import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import { LeadStatus, NotificationType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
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
  totalCallsMock: number;
  totalTalkTimeMinutesMock: number;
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
  ) {}

  /**
   * Deterministically derives a plausible-looking call/talk-time metric from
   * a user id and a lead count, since no call-tracking/telephony integration
   * exists yet in this scaffold. Swap this out for real CDR-derived data
   * once a telephony integration module is added.
   */
  private mockCallMetrics(userId: string, activeLeadCount: number): { calls: number; talkTimeMinutes: number } {
    const hash = crypto.createHash('md5').update(userId).digest();
    const baseCallsPerLead = 2 + (hash[0] % 4); // 2-5 calls per active lead
    const avgCallMinutes = 3 + (hash[1] % 6); // 3-8 minutes per call
    const calls = activeLeadCount * baseCallsPerLead + (hash[2] % 5);
    const talkTimeMinutes = calls * avgCallMinutes;
    return { calls, talkTimeMinutes };
  }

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

      const { calls, talkTimeMinutes } = this.mockCallMetrics(member.id, activeLeadCount);

      results.push({
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        activeLeadCount,
        totalCallsMock: calls,
        totalTalkTimeMinutesMock: talkTimeMinutes,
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
      email: employee.email,
      role: employee.role,
      phone: employee.phone,
      employeeCode: employee.employeeCode,
      photoUrl: employee.photoUrl,
      joiningDate: employee.createdAt,
      isActive: employee.isActive,
      isVerified: employee.isVerified,
      isTemporaryPassword: employee.isTemporaryPassword,
      managerId: employee.managerId,
      managerName: employee.manager ? `${employee.manager.firstName} ${employee.manager.lastName}` : null,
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

  async changeEmail(actor: AuthenticatedUser, dto: ChangeEmailDto): Promise<EmployeeProfile> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });

    const passwordMatches = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!passwordMatches) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const existing = await this.prisma.user.findUnique({
      where: { organizationId_email: { organizationId: actor.organizationId, email: dto.newEmail } },
    });
    if (existing && existing.id !== actor.userId) {
      throw new ConflictException('A user with this email already exists in your organization');
    }

    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: actor.userId }, data: { email: dto.newEmail } }),
      this.prisma.notification.create({
        data: {
          organizationId: actor.organizationId,
          userId: actor.userId,
          type: NotificationType.GENERIC,
          title: 'Email updated',
          message: `Your login email was changed to ${dto.newEmail}.`,
        },
      }),
    ]);

    return this.getProfile(actor, actor.userId);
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
