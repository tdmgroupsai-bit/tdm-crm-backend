import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EmployeeActivity, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { managerLeadScope } from '../../../common/utils/lead-scope.util';
import {
  businessDateOnly,
  businessDaysBetween,
  businessDayEndInstant,
  businessDayStartInstant,
} from '../../../common/utils/business-date.util';
import { LogActivityDto } from '../dto/log-activity.dto';
import { WORKED_LEADS_INCLUDE } from './attendance.service';

const MAX_REPORT_RANGE_DAYS = 366;

const startOfDay = businessDayStartInstant;
const endOfDay = businessDayEndInstant;

@Injectable()
export class ActivitiesService {
  constructor(private readonly prisma: PrismaService) {}

  async log(actor: AuthenticatedUser, dto: LogActivityDto): Promise<EmployeeActivity> {
    const todayAttendance = await this.prisma.attendance.findUnique({
      where: { userId_date: { userId: actor.userId, date: businessDateOnly() } },
    });
    if (!todayAttendance?.checkInAt) {
      throw new BadRequestException('You must check in before logging any activity for today');
    }
    if (todayAttendance.checkOutAt) {
      throw new BadRequestException('You have already checked out for today — no more activity can be logged');
    }

    if (dto.leadId) {
      const lead = await this.prisma.lead.findFirst({
        where: {
          id: dto.leadId,
          organizationId: actor.organizationId,
          // A Manager can only log work against their own or their team's leads.
          ...(actor.role === UserRole.MANAGER ? managerLeadScope(actor.userId) : {}),
        },
      });
      if (!lead) {
        throw new NotFoundException('leadId does not reference a lead in your organization');
      }
    }

    return this.prisma.employeeActivity.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        type: dto.type,
        description: dto.description,
        leadId: dto.leadId,
      },
    });
  }

  async getMine(actor: AuthenticatedUser, dateStr?: string) {
    return this.getForUser(actor.userId, dateStr);
  }

  async getForEmployee(actor: AuthenticatedUser, employeeId: string, dateStr?: string) {
    const employee = await this.prisma.user.findUnique({ where: { id: employeeId } });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    const isSelf = employee.id === actor.userId;
    const isPrivilegedViewer = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;

    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
      throw new ForbiddenException('You do not have permission to view this employee activity log');
    }

    return this.getForUser(employeeId, dateStr);
  }

  async getTeamForDate(actor: AuthenticatedUser, dateStr?: string) {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can request team activity');
    }

    const directReports = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, managerId: actor.userId, isActive: true },
      orderBy: { firstName: 'asc' },
    });

    return this.groupByUser(directReports, dateStr);
  }

  async getOrgForDate(actor: AuthenticatedUser, dateStr?: string) {
    if (!([UserRole.ADMIN, UserRole.SUPER_ADMIN] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Admins can request org-wide activity');
    }

    const orgMembers = await this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        role: { in: [UserRole.MANAGER, UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT] },
      },
      orderBy: [{ managerId: 'asc' }, { firstName: 'asc' }],
    });

    return this.groupByUser(orgMembers, dateStr);
  }

  private async groupByUser(
    members: { id: string; firstName: string; lastName: string; role: UserRole; managerId: string | null }[],
    dateStr?: string,
  ) {
    const date = dateStr ? startOfDay(dateStr) : startOfDay();
    const activities = await this.prisma.employeeActivity.findMany({
      where: { userId: { in: members.map((m) => m.id) }, occurredAt: { gte: date, lte: endOfDay(date) } },
      orderBy: { occurredAt: 'desc' },
      include: { lead: { select: { id: true, fullName: true } } },
    });
    const byUserId = new Map<string, typeof activities>();
    for (const activity of activities) {
      const list = byUserId.get(activity.userId) ?? [];
      list.push(activity);
      byUserId.set(activity.userId, list);
    }

    return members.map((member) => ({
      userId: member.id,
      fullName: `${member.firstName} ${member.lastName}`,
      role: member.role,
      managerId: member.managerId,
      activities: byUserId.get(member.id) ?? [],
    }));
  }

  /**
   * Day-by-day report of attendance + logged activity for one employee over
   * an arbitrary date range — the data source for the Daily/Weekly/Monthly
   * employee report. Weekly/monthly rollups are computed client-side from
   * this same per-day list so the aggregation logic lives in one place.
   */
  async getReport(actor: AuthenticatedUser, employeeId: string | undefined, fromStr: string, toStr: string) {
    const targetId = employeeId ?? actor.userId;

    const employee = await this.prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, firstName: true, lastName: true, role: true, managerId: true, organizationId: true },
    });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    const isSelf = employee.id === actor.userId;
    const isPrivilegedViewer = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;
    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
      throw new ForbiddenException('You do not have permission to view this employee report');
    }

    const from = businessDateOnly(fromStr);
    const to = businessDateOnly(toStr);
    if (from.getTime() > to.getTime()) {
      throw new BadRequestException('`from` must be on or before `to`');
    }
    const spanDays = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
    if (spanDays > MAX_REPORT_RANGE_DAYS) {
      throw new BadRequestException(`Date range cannot exceed ${MAX_REPORT_RANGE_DAYS} days`);
    }

    const [attendances, activities] = await Promise.all([
      this.prisma.attendance.findMany({
        where: { userId: targetId, date: { gte: from, lte: to } },
        include: WORKED_LEADS_INCLUDE,
      }),
      this.prisma.employeeActivity.findMany({
        where: { userId: targetId, occurredAt: { gte: businessDayStartInstant(from), lte: businessDayEndInstant(to) } },
        include: { lead: { select: { id: true, fullName: true } } },
        orderBy: { occurredAt: 'asc' },
      }),
    ]);

    const attendanceByDay = new Map(attendances.map((a) => [a.date.toISOString(), a]));
    const activitiesByDay = new Map<string, typeof activities>();
    for (const activity of activities) {
      const key = businessDateOnly(activity.occurredAt).toISOString();
      const list = activitiesByDay.get(key) ?? [];
      list.push(activity);
      activitiesByDay.set(key, list);
    }

    const days = businessDaysBetween(from, to).map((date) => {
      const key = date.toISOString();
      const attendance = attendanceByDay.get(key);
      return {
        date: key,
        attendance: attendance
          ? {
              status: attendance.status,
              checkInAt: attendance.checkInAt,
              checkOutAt: attendance.checkOutAt,
              checkOutSummary: attendance.checkOutSummary,
              checkOutCounts: attendance.checkOutCounts,
              workedLeads: attendance.workedLeads,
            }
          : null,
        activities: activitiesByDay.get(key) ?? [],
      };
    });

    return {
      employee: { id: employee.id, fullName: `${employee.firstName} ${employee.lastName}`, role: employee.role },
      from: from.toISOString(),
      to: to.toISOString(),
      days,
    };
  }

  private async getForUser(userId: string, dateStr?: string) {
    const date = dateStr ? startOfDay(dateStr) : startOfDay();
    return this.prisma.employeeActivity.findMany({
      where: { userId, occurredAt: { gte: date, lte: endOfDay(date) } },
      orderBy: { occurredAt: 'desc' },
      include: { lead: { select: { id: true, fullName: true } } },
    });
  }
}
