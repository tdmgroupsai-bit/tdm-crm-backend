import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Attendance, AttendanceMarkedBy, AttendanceStatus, LeaveStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { BUSINESS_TIMEZONE, businessDateOnly, businessStartOfMonth } from '../../../common/utils/business-date.util';
import { CheckInDto } from '../dto/check-in.dto';
import { AttendanceRangeQueryDto } from '../dto/attendance-range-query.dto';

const startOfDay = businessDateOnly;
const startOfMonth = businessStartOfMonth;

@Injectable()
export class AttendanceService {
  private readonly logger = new Logger(AttendanceService.name);

  constructor(private readonly prisma: PrismaService) {}

  async checkIn(actor: AuthenticatedUser, dto: CheckInDto): Promise<Attendance> {
    const today = startOfDay();

    const onApprovedLeave = await this.prisma.leaveRequest.findFirst({
      where: {
        userId: actor.userId,
        status: LeaveStatus.APPROVED,
        startDate: { lte: today },
        endDate: { gte: today },
      },
    });
    if (onApprovedLeave) {
      throw new BadRequestException('You are on approved leave today, so attendance cannot be checked in');
    }

    const existing = await this.prisma.attendance.findUnique({
      where: { userId_date: { userId: actor.userId, date: today } },
    });
    if (existing?.checkInAt) {
      throw new ConflictException('You have already checked in for today');
    }

    // A record can already exist without a real check-in — e.g. a
    // Manager/System placeholder (ON_LEAVE reviewal, or an absentee-cron
    // artifact) — in which case the employee should still be able to check
    // in over it rather than being blocked by ConflictException.
    if (existing) {
      return this.prisma.attendance.update({
        where: { id: existing.id },
        data: {
          status: dto.dayType,
          markedBy: AttendanceMarkedBy.EMPLOYEE,
          checkInAt: new Date(),
          checkOutAt: null,
          leaveRequestId: null,
          notes: dto.notes,
        },
      });
    }

    return this.prisma.attendance.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        date: today,
        status: dto.dayType,
        markedBy: AttendanceMarkedBy.EMPLOYEE,
        checkInAt: new Date(),
        notes: dto.notes,
      },
    });
  }

  async checkOut(actor: AuthenticatedUser): Promise<Attendance> {
    const today = startOfDay();

    const existing = await this.prisma.attendance.findUnique({
      where: { userId_date: { userId: actor.userId, date: today } },
    });
    if (!existing?.checkInAt) {
      throw new BadRequestException('You have not checked in today yet');
    }
    if (existing.checkOutAt) {
      throw new ConflictException('You have already checked out for today');
    }

    return this.prisma.attendance.update({
      where: { id: existing.id },
      data: { checkOutAt: new Date() },
    });
  }

  async getToday(actor: AuthenticatedUser): Promise<Attendance | null> {
    return this.prisma.attendance.findUnique({
      where: { userId_date: { userId: actor.userId, date: startOfDay() } },
    });
  }

  async getMyAttendance(actor: AuthenticatedUser, query: AttendanceRangeQueryDto): Promise<Attendance[]> {
    return this.getAttendanceForUser(actor.userId, query);
  }

  async getEmployeeAttendance(
    actor: AuthenticatedUser,
    employeeId: string,
    query: AttendanceRangeQueryDto,
  ): Promise<Attendance[]> {
    const employee = await this.prisma.user.findUnique({ where: { id: employeeId } });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    const isSelf = employee.id === actor.userId;
    const isPrivilegedViewer = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;

    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
      throw new ForbiddenException('You do not have permission to view this employee attendance');
    }

    return this.getAttendanceForUser(employeeId, query);
  }

  async getTeamAttendanceForDate(actor: AuthenticatedUser, dateStr?: string) {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can request team attendance');
    }

    const date = startOfDay(dateStr ?? new Date());
    const isToday = date.getTime() === startOfDay().getTime();

    const directReports = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, managerId: actor.userId, isActive: true },
      orderBy: { firstName: 'asc' },
    });

    const attendances = await this.prisma.attendance.findMany({
      where: { userId: { in: directReports.map((u) => u.id) }, date },
    });
    const byUserId = new Map(attendances.map((a) => [a.userId, a]));

    return directReports.map((member) => {
      const record = byUserId.get(member.id);
      return {
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        status: record?.status ?? (isToday ? null : AttendanceStatus.ABSENT),
        checkInAt: record?.checkInAt ?? null,
        checkOutAt: record?.checkOutAt ?? null,
        notes: record?.notes ?? null,
      };
    });
  }

  /**
   * Org-wide attendance for a single day, for Admin/Super Admin oversight —
   * every active Manager/Presales/Postsales/Agent, not just the caller's
   * direct reports (Admins never check in themselves, so they're excluded
   * from the list rather than showing up as permanently "not checked in").
   */
  async getOrgAttendanceForDate(actor: AuthenticatedUser, dateStr?: string) {
    if (!([UserRole.ADMIN, UserRole.SUPER_ADMIN] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Admins can request org-wide attendance');
    }

    const date = startOfDay(dateStr ?? new Date());
    const isToday = date.getTime() === startOfDay().getTime();

    const orgMembers = await this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        role: { in: [UserRole.MANAGER, UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT] },
      },
      orderBy: [{ managerId: 'asc' }, { firstName: 'asc' }],
    });

    const attendances = await this.prisma.attendance.findMany({
      where: { userId: { in: orgMembers.map((u) => u.id) }, date },
    });
    const byUserId = new Map(attendances.map((a) => [a.userId, a]));

    return orgMembers.map((member) => {
      const record = byUserId.get(member.id);
      return {
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        managerId: member.managerId,
        status: record?.status ?? (isToday ? null : AttendanceStatus.ABSENT),
        checkInAt: record?.checkInAt ?? null,
        checkOutAt: record?.checkOutAt ?? null,
        notes: record?.notes ?? null,
      };
    });
  }

  private async getAttendanceForUser(userId: string, query: AttendanceRangeQueryDto): Promise<Attendance[]> {
    const from = query.from ? startOfDay(query.from) : startOfMonth();
    const to = query.to ? startOfDay(query.to) : startOfDay();

    return this.prisma.attendance.findMany({
      where: { userId, date: { gte: from, lte: to } },
      orderBy: { date: 'desc' },
    });
  }

  /**
   * Runs nightly: any active user with no attendance record for the day
   * that just ended, and no approved leave covering it, is marked ABSENT.
   * This is what makes "not checked in" mean something instead of silence.
   */
  @Cron('55 23 * * *', { timeZone: BUSINESS_TIMEZONE })
  async markAbsenteesForToday(): Promise<void> {
    const today = startOfDay();

    const activeUsers = await this.prisma.user.findMany({
      where: { isActive: true, isDeleted: false },
      select: { id: true, organizationId: true },
    });

    const alreadyMarked = await this.prisma.attendance.findMany({
      where: { date: today, userId: { in: activeUsers.map((u) => u.id) } },
      select: { userId: true },
    });
    const markedUserIds = new Set(alreadyMarked.map((a) => a.userId));

    const onLeave = await this.prisma.leaveRequest.findMany({
      where: {
        status: LeaveStatus.APPROVED,
        startDate: { lte: today },
        endDate: { gte: today },
        userId: { in: activeUsers.map((u) => u.id) },
      },
      select: { userId: true },
    });
    const onLeaveUserIds = new Set(onLeave.map((l) => l.userId));

    const toMarkAbsent = activeUsers.filter((u) => !markedUserIds.has(u.id) && !onLeaveUserIds.has(u.id));

    if (toMarkAbsent.length === 0) {
      return;
    }

    await this.prisma.attendance.createMany({
      data: toMarkAbsent.map((u) => ({
        organizationId: u.organizationId,
        userId: u.id,
        date: today,
        status: AttendanceStatus.ABSENT,
        markedBy: AttendanceMarkedBy.SYSTEM,
      })),
      skipDuplicates: true,
    });

    this.logger.log(`Auto-marked ${toMarkAbsent.length} user(s) ABSENT for ${today.toISOString().slice(0, 10)}`);
  }
}
