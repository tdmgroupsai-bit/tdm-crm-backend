import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Attendance, AttendanceLocationSource, AttendanceMarkedBy, AttendanceStatus, LeaveStatus, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadVisibilityWhere } from '../../../common/utils/lead-scope.util';
import { isOrgWide } from '../../../common/access/access.util';
import { HIERARCHY_MEMBERS_WHERE, oversees, TEAM_MEMBER_SELECT, teamMembersWhere } from '../utils/team-scope.util';
import { BUSINESS_TIMEZONE, businessDateOnly, businessStartOfMonth } from '../../../common/utils/business-date.util';
import { CheckInDto } from '../dto/check-in.dto';
import { CheckOutDto } from '../dto/check-out.dto';
import { LocationPingDto } from '../dto/location-ping.dto';
import { AttendanceRangeQueryDto } from '../dto/attendance-range-query.dto';
import { normaliseWorkReportCounts, totalOfWorkReportCounts } from '../constants/work-report.constants';
import { metricsFedByCounts } from '../constants/target.constants';

const startOfDay = businessDateOnly;
const startOfMonth = businessStartOfMonth;

// Included on every attendance read so the check-out work report (summary
// + leads worked on) travels with the record wherever it's shown.
export const WORKED_LEADS_INCLUDE = {
  workedLeads: {
    select: { lead: { select: { id: true, fullName: true, leadNumber: true, status: true } } },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.AttendanceInclude;

export type AttendanceWithWorkedLeads = Prisma.AttendanceGetPayload<{ include: typeof WORKED_LEADS_INCLUDE }>;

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

    const now = new Date();
    const hasLocation = typeof dto.lat === 'number' && typeof dto.lng === 'number';
    const locationData = hasLocation
      ? { checkInLat: dto.lat, checkInLng: dto.lng, checkInAccuracy: dto.accuracy ?? null }
      : {};

    return this.prisma.$transaction(async (tx) => {
      // A record can already exist without a real check-in — e.g. a
      // Manager/System placeholder (ON_LEAVE reviewal, or an absentee-cron
      // artifact) — in which case the employee should still be able to check
      // in over it rather than being blocked by ConflictException.
      const attendance = existing
        ? await tx.attendance.update({
            where: { id: existing.id },
            data: {
              status: dto.dayType,
              markedBy: AttendanceMarkedBy.EMPLOYEE,
              checkInAt: now,
              checkOutAt: null,
              leaveRequestId: null,
              notes: dto.notes,
              ...locationData,
            },
          })
        : await tx.attendance.create({
            data: {
              organizationId: actor.organizationId,
              userId: actor.userId,
              date: today,
              status: dto.dayType,
              markedBy: AttendanceMarkedBy.EMPLOYEE,
              checkInAt: now,
              notes: dto.notes,
              ...locationData,
            },
          });

      if (hasLocation) {
        await tx.attendanceLocationPing.create({
          data: {
            organizationId: actor.organizationId,
            attendanceId: attendance.id,
            userId: actor.userId,
            source: AttendanceLocationSource.CHECK_IN,
            lat: dto.lat as number,
            lng: dto.lng as number,
            accuracy: dto.accuracy ?? null,
            capturedAt: now,
          },
        });
      }

      return attendance;
    });
  }

  /**
   * Records a periodic location ping for the employee's open work day — sent
   * by the browser roughly every 20 minutes while the CRM is open. Refused
   * unless the employee is checked in and has not checked out yet.
   */
  async recordLocation(actor: AuthenticatedUser, dto: LocationPingDto): Promise<{ ok: true; capturedAt: Date }> {
    const today = startOfDay();
    const attendance = await this.prisma.attendance.findUnique({
      where: { userId_date: { userId: actor.userId, date: today } },
      select: { id: true, checkInAt: true, checkOutAt: true },
    });
    if (!attendance?.checkInAt) {
      throw new BadRequestException('Check in first to share your location');
    }
    if (attendance.checkOutAt) {
      throw new BadRequestException('You have already checked out for today');
    }

    const now = new Date();
    await this.prisma.attendanceLocationPing.create({
      data: {
        organizationId: actor.organizationId,
        attendanceId: attendance.id,
        userId: actor.userId,
        source: AttendanceLocationSource.PING,
        lat: dto.lat,
        lng: dto.lng,
        accuracy: dto.accuracy ?? null,
        capturedAt: now,
      },
    });
    return { ok: true, capturedAt: now };
  }

  /**
   * The check-in point and the full ping trail for one employee on one day —
   * for the employee themselves, their Manager, or an Admin/Super Admin.
   */
  async getEmployeeLocations(actor: AuthenticatedUser, employeeId: string, dateStr?: string) {
    const employee = await this.prisma.user.findUnique({ where: { id: employeeId } });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }
    const isSelf = employee.id === actor.userId;
    const isPrivilegedViewer = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;
    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
      throw new ForbiddenException('You do not have permission to view this employee location');
    }

    const date = startOfDay(dateStr ?? new Date());
    const attendance = await this.prisma.attendance.findUnique({
      where: { userId_date: { userId: employeeId, date } },
      select: { id: true, checkInAt: true, checkInLat: true, checkInLng: true, checkInAccuracy: true },
    });
    if (!attendance) {
      return { date, checkIn: null, pings: [], last: null };
    }
    const pings = await this.prisma.attendanceLocationPing.findMany({
      where: { attendanceId: attendance.id },
      orderBy: { capturedAt: 'asc' },
      select: { lat: true, lng: true, accuracy: true, source: true, capturedAt: true },
    });
    const checkIn =
      attendance.checkInLat != null && attendance.checkInLng != null
        ? { lat: attendance.checkInLat, lng: attendance.checkInLng, accuracy: attendance.checkInAccuracy, at: attendance.checkInAt }
        : null;
    return { date, checkIn, pings, last: pings.length ? pings[pings.length - 1] : null };
  }

  /**
   * Checking out requires the day's work report: counters for what was done
   * (calls, site visits, meetings...) and/or a note, plus, optionally, which
   * leads it was done on.
   */
  async checkOut(actor: AuthenticatedUser, dto: CheckOutDto): Promise<AttendanceWithWorkedLeads> {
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

    const counts = dto.counts ? normaliseWorkReportCounts(dto.counts) : null;
    const summary = dto.summary?.trim() || null;
    if (!summary && totalOfWorkReportCounts(counts) === 0) {
      throw new BadRequestException("Add at least one count (or a note) about today's work to check out");
    }

    const leadIds = dto.leadIds ?? [];

    // Counts that go toward one of today's targets need the leads behind them.
    const fedMetrics = metricsFedByCounts(counts);
    if (leadIds.length === 0 && fedMetrics.length > 0) {
      const runningTargets = await this.prisma.target.count({
        where: { userId: actor.userId, metric: { in: fedMetrics }, startDate: { lte: today }, endDate: { gte: today } },
      });
      if (runningTargets > 0) {
        throw new BadRequestException("Pick the leads you worked on — today's counts go toward your targets");
      }
    }

    if (leadIds.length > 0) {
      const matchingLeads = await this.prisma.lead.count({
        where: {
          id: { in: leadIds },
          organizationId: actor.organizationId,
          // Only leads the reporter can see (mirrors LeadsService.findAll).
          ...leadVisibilityWhere(actor),
        },
      });
      if (matchingLeads !== leadIds.length) {
        throw new BadRequestException('One or more of the selected leads do not exist or are not assigned to you');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // Conditional on checkOutAt still being null, so a double-submitted
      // check-out can't record the day's report twice.
      const { count } = await tx.attendance.updateMany({
        where: { id: existing.id, checkOutAt: null },
        data: {
          checkOutAt: new Date(),
          checkOutSummary: summary,
          // Stored only when something was counted, so a text-only report stays text-only.
          checkOutCounts: totalOfWorkReportCounts(counts) > 0 ? (counts as Prisma.InputJsonValue) : Prisma.DbNull,
        },
      });
      if (count === 0) {
        throw new ConflictException('You have already checked out for today');
      }

      if (leadIds.length > 0) {
        await tx.attendanceLead.createMany({
          data: leadIds.map((leadId) => ({ attendanceId: existing.id, leadId })),
        });
      }

      return tx.attendance.findUniqueOrThrow({ where: { id: existing.id }, include: WORKED_LEADS_INCLUDE });
    });
  }

  async getToday(actor: AuthenticatedUser): Promise<AttendanceWithWorkedLeads | null> {
    return this.prisma.attendance.findUnique({
      where: { userId_date: { userId: actor.userId, date: startOfDay() } },
      include: WORKED_LEADS_INCLUDE,
    });
  }

  async getMyAttendance(actor: AuthenticatedUser, query: AttendanceRangeQueryDto): Promise<AttendanceWithWorkedLeads[]> {
    return this.getAttendanceForUser(actor.userId, query);
  }

  async getEmployeeAttendance(
    actor: AuthenticatedUser,
    employeeId: string,
    query: AttendanceRangeQueryDto,
  ): Promise<AttendanceWithWorkedLeads[]> {
    const employee = await this.prisma.user.findUnique({ where: { id: employeeId } });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    // Yourself, or anyone below you in your team (everyone, for the MD / a system admin).
    if (employee.id !== actor.userId && !oversees(actor, employee)) {
      throw new ForbiddenException('You do not have permission to view this employee attendance');
    }

    return this.getAttendanceForUser(employeeId, query);
  }

  async getTeamAttendanceForDate(actor: AuthenticatedUser, dateStr?: string) {
    const date = startOfDay(dateStr ?? new Date());
    const isToday = date.getTime() === startOfDay().getTime();

    // Everyone below the actor, at any depth — not just their direct reports.
    const directReports = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, isActive: true, isDeleted: false, ...teamMembersWhere(actor) },
      select: TEAM_MEMBER_SELECT,
      orderBy: { firstName: 'asc' },
    });

    const attendances = await this.prisma.attendance.findMany({
      where: { userId: { in: directReports.map((u) => u.id) }, date },
      include: WORKED_LEADS_INCLUDE,
    });
    const byUserId = new Map(attendances.map((a) => [a.userId, a]));
    const lastLoc = await this.lastLocationsByAttendance(attendances.map((a) => a.id));

    return directReports.map((member) => {
      const record = byUserId.get(member.id);
      return {
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        designationName: member.designation?.name ?? null,
        managerId: member.managerId,
        status: record?.status ?? (isToday ? null : AttendanceStatus.ABSENT),
        checkInAt: record?.checkInAt ?? null,
        checkOutAt: record?.checkOutAt ?? null,
        notes: record?.notes ?? null,
        checkOutSummary: record?.checkOutSummary ?? null,
        checkOutCounts: record?.checkOutCounts ?? null,
        workedLeads: record?.workedLeads ?? [],
        checkInLocation: this.checkInLocationOf(record),
        lastLocation: record ? (lastLoc.get(record.id) ?? this.checkInLocationOf(record)) : null,
      };
    });
  }

  /**
   * Org-wide attendance for a single day, for MD / system-admin oversight —
   * everyone in the sales hierarchy, not just the caller's team (the MD never
   * checks in, so they're excluded rather than showing up as permanently
   * "not checked in").
   */
  async getOrgAttendanceForDate(actor: AuthenticatedUser, dateStr?: string) {
    if (!isOrgWide(actor)) {
      throw new ForbiddenException('Only the Managing Director or a system admin can request org-wide attendance');
    }

    const date = startOfDay(dateStr ?? new Date());
    const isToday = date.getTime() === startOfDay().getTime();

    const orgMembers = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, isActive: true, isDeleted: false, ...HIERARCHY_MEMBERS_WHERE },
      select: TEAM_MEMBER_SELECT,
      orderBy: [{ managerId: 'asc' }, { firstName: 'asc' }],
    });

    const attendances = await this.prisma.attendance.findMany({
      where: { userId: { in: orgMembers.map((u) => u.id) }, date },
      include: WORKED_LEADS_INCLUDE,
    });
    const byUserId = new Map(attendances.map((a) => [a.userId, a]));
    const lastLoc = await this.lastLocationsByAttendance(attendances.map((a) => a.id));

    return orgMembers.map((member) => {
      const record = byUserId.get(member.id);
      return {
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        designationName: member.designation?.name ?? null,
        managerId: member.managerId,
        status: record?.status ?? (isToday ? null : AttendanceStatus.ABSENT),
        checkInAt: record?.checkInAt ?? null,
        checkOutAt: record?.checkOutAt ?? null,
        notes: record?.notes ?? null,
        checkOutSummary: record?.checkOutSummary ?? null,
        checkOutCounts: record?.checkOutCounts ?? null,
        workedLeads: record?.workedLeads ?? [],
        checkInLocation: this.checkInLocationOf(record),
        lastLocation: record ? (lastLoc.get(record.id) ?? this.checkInLocationOf(record)) : null,
      };
    });
  }

  /** Latest location ping per attendance row (for team/org day rollups). */
  private async lastLocationsByAttendance(attendanceIds: string[]) {
    const map = new Map<string, { lat: number; lng: number; accuracy: number | null; capturedAt: Date }>();
    if (attendanceIds.length === 0) return map;
    const pings = await this.prisma.attendanceLocationPing.findMany({
      where: { attendanceId: { in: attendanceIds } },
      orderBy: { capturedAt: 'desc' },
      distinct: ['attendanceId'],
      select: { attendanceId: true, lat: true, lng: true, accuracy: true, capturedAt: true },
    });
    for (const p of pings) {
      map.set(p.attendanceId, { lat: p.lat, lng: p.lng, accuracy: p.accuracy, capturedAt: p.capturedAt });
    }
    return map;
  }

  private checkInLocationOf(
    record: { checkInLat: number | null; checkInLng: number | null; checkInAccuracy: number | null; checkInAt: Date | null } | undefined,
  ) {
    if (!record || record.checkInLat == null || record.checkInLng == null) return null;
    return { lat: record.checkInLat, lng: record.checkInLng, accuracy: record.checkInAccuracy, capturedAt: record.checkInAt };
  }

  private async getAttendanceForUser(userId: string, query: AttendanceRangeQueryDto): Promise<AttendanceWithWorkedLeads[]> {
    const from = query.from ? startOfDay(query.from) : startOfMonth();
    const to = query.to ? startOfDay(query.to) : startOfDay();

    return this.prisma.attendance.findMany({
      where: { userId, date: { gte: from, lte: to } },
      orderBy: { date: 'desc' },
      include: WORKED_LEADS_INCLUDE,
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
