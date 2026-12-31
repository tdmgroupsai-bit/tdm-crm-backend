import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  EmployeeActivityType,
  LeadActivityType,
  LeadIntakeChannel,
  LeadStatus,
  NotificationType,
  Prisma,
  Target,
  TargetMetric,
  TargetPeriodType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadVisibilityWhere } from '../../../common/utils/lead-scope.util';
import { hasPermission } from '../../../common/access/access.util';
import { HIERARCHY_MEMBERS_WHERE, oversees, teamMembersWhere } from '../utils/team-scope.util';
import { businessDateOnly, businessDaysBetween } from '../../../common/utils/business-date.util';
import { AddTargetProgressDto, WarnTargetDto } from '../dto/add-target-progress.dto';
import { SetTargetDto, UpdateTargetDto } from '../dto/set-target.dto';
import {
  addDays,
  dayStartInstant,
  daysInclusive,
  formatTargetPeriod,
  formatTargetValue,
  MAX_TARGET_PERIOD_DAYS,
  parseDateOnly,
  periodEndInstant,
  periodMidpoint,
  reportValueFor,
  resolveTargetPeriod,
  TARGET_AMOUNT_METRICS,
  TARGET_METRIC_LABELS,
  TARGET_REPORT_KEYS,
  toDateKey,
} from '../constants/target.constants';

/**
 * Who a target can be set for: everyone in the sales hierarchy (Director down
 * to SE) — not the MD, system admins or Super Admins who run the org.
 */
const TARGETABLE_WHERE: Prisma.UserWhereInput = HIERARCHY_MEMBERS_WHERE;

export const TARGET_INCLUDE = {
  user: { select: { id: true, firstName: true, lastName: true, role: true, managerId: true, isActive: true, isDeleted: true } },
  setBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.TargetInclude;

export type TargetWithPeople = Prisma.TargetGetPayload<{ include: typeof TARGET_INCLUDE }>;

const LEAD_SUMMARY = { id: true, fullName: true, leadNumber: true, status: true } satisfies Prisma.LeadSelect;

/**
 * UPCOMING: hasn't started. COMPLETED: reached (even while still running).
 * NOT_COMPLETED: over without being reached. IN_PROGRESS: running, not reached yet.
 */
export type TargetStatus = 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED' | 'NOT_COMPLETED';

export interface TargetProgress {
  id: string;
  userId: string;
  fullName: string;
  role: UserRole;
  metric: TargetMetric;
  periodType: TargetPeriodType;
  startDate: string;
  endDate: string;
  periodLabel: string;
  targetValue: number;
  actualValue: number;
  percent: number;
  status: TargetStatus;
  /** Half the period has gone and less than half is done. */
  behind: boolean;
  setBy: { id: string; fullName: string };
  lastWarnedAt: Date | null;
}

/** One day of a target: the check-out report's number, what the CRM recorded, and what counted (the higher). */
export interface TargetDay {
  date: string;
  fromReport: number;
  recorded: number;
  counted: number;
}

const fullName = (u: { firstName: string; lastName: string }) => `${u.firstName} ${u.lastName}`.trim();

@Injectable()
export class TargetsService {
  private readonly logger = new Logger(TargetsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // -------------------------------------------------------------------------
  // Setting targets
  // -------------------------------------------------------------------------

  /**
   * Sets one target, or changes its value if the same person already has a
   * target of that type for exactly that period. Needs `targets.set`, and the
   * person must be below the caller in the reporting tree (anyone in the
   * hierarchy for the MD / a system admin).
   */
  async setTarget(actor: AuthenticatedUser, dto: SetTargetDto): Promise<TargetProgress> {
    const employee = await this.assertCanManageEmployee(actor, dto.userId);
    const { periodType, startDate, endDate } = this.periodFromDto(dto);

    // A period that is already over gets no alerts — they are for live targets.
    const now = new Date();
    const alreadyOver = periodEndInstant(endDate) <= now ? now : null;

    const target = await this.prisma.target.upsert({
      where: { userId_metric_startDate_endDate: { userId: employee.id, metric: dto.metric, startDate, endDate } },
      create: {
        organizationId: actor.organizationId,
        userId: employee.id,
        metric: dto.metric,
        targetValue: dto.targetValue,
        periodType,
        startDate,
        endDate,
        setById: actor.userId,
        behindCheckedAt: alreadyOver,
        missedCheckedAt: alreadyOver,
      },
      update: { targetValue: dto.targetValue, periodType, setById: actor.userId },
      include: TARGET_INCLUDE,
    });
    return this.progressFor(target);
  }

  async updateTarget(actor: AuthenticatedUser, targetId: string, dto: UpdateTargetDto): Promise<TargetProgress> {
    const target = await this.findTarget(actor, targetId);
    await this.assertCanManageEmployee(actor, target.userId);
    const updated = await this.prisma.target.update({
      where: { id: target.id },
      data: { targetValue: dto.targetValue, setById: actor.userId },
      include: TARGET_INCLUDE,
    });
    return this.progressFor(updated);
  }

  async deleteTarget(actor: AuthenticatedUser, targetId: string): Promise<{ deleted: true }> {
    const target = await this.findTarget(actor, targetId);
    await this.assertCanManageEmployee(actor, target.userId);
    await this.prisma.target.delete({ where: { id: target.id } });
    return { deleted: true };
  }

  // -------------------------------------------------------------------------
  // Reading targets
  // -------------------------------------------------------------------------

  /** The caller's own targets that overlap the date range (default: this month). */
  async listMine(actor: AuthenticatedUser, from?: string, to?: string): Promise<TargetProgress[]> {
    const range = parseTargetRange(from, to);
    const targets = await this.prisma.target.findMany({
      where: { organizationId: actor.organizationId, userId: actor.userId, ...overlapping(range) },
      include: TARGET_INCLUDE,
      orderBy: [{ startDate: 'asc' }, { metric: 'asc' }],
    });
    return Promise.all(targets.map((t) => this.progressFor(t)));
  }

  /**
   * Everyone below the caller at any depth (the whole hierarchy for the MD / a
   * system admin) and their targets that overlap the date range — so a
   * senior's rollup covers their entire team, not just direct reports.
   */
  async listTeam(actor: AuthenticatedUser, from?: string, to?: string) {
    const range = parseTargetRange(from, to);
    const members = await this.teamMembers(actor);
    const targets = await this.prisma.target.findMany({
      where: { organizationId: actor.organizationId, userId: { in: members.map((m) => m.id) }, ...overlapping(range) },
      include: TARGET_INCLUDE,
      orderBy: [{ startDate: 'asc' }, { metric: 'asc' }],
    });
    return {
      from: toDateKey(range.from),
      to: toDateKey(range.to),
      members: members.map((m) => ({
        userId: m.id,
        fullName: fullName(m),
        role: m.role,
        managerId: m.managerId,
        designationCode: m.designation?.code ?? null,
        designationName: m.designation?.name ?? null,
        level: m.designation?.level ?? null,
      })),
      targets: await Promise.all(targets.map((t) => this.progressFor(t))),
    };
  }

  /** One employee's targets overlapping a range — the caller is responsible for the access check. */
  async listForEmployee(organizationId: string, userId: string, from?: string, to?: string): Promise<TargetProgress[]> {
    const range = parseTargetRange(from, to);
    const targets = await this.prisma.target.findMany({
      where: { organizationId, userId, ...overlapping(range) },
      include: TARGET_INCLUDE,
      orderBy: [{ startDate: 'asc' }, { metric: 'asc' }],
    });
    return Promise.all(targets.map((t) => this.progressFor(t)));
  }

  /** Targets running today for these people, grouped by person. */
  async listRunningToday(organizationId: string, userIds: string[]): Promise<Map<string, TargetProgress[]>> {
    const today = businessDateOnly();
    const targets = await this.prisma.target.findMany({
      where: { organizationId, userId: { in: userIds }, startDate: { lte: today }, endDate: { gte: today } },
      include: TARGET_INCLUDE,
      orderBy: [{ startDate: 'asc' }, { metric: 'asc' }],
    });
    const byUser = new Map<string, TargetProgress[]>();
    for (const progress of await Promise.all(targets.map((t) => this.progressFor(t)))) {
      byUser.set(progress.userId, [...(byUser.get(progress.userId) ?? []), progress]);
    }
    return byUser;
  }

  /**
   * One target in full: its progress, the day-by-day count, every "Add
   * progress" entry with its leads, and the leads picked at check-out on the
   * days it covers.
   */
  async getDetail(actor: AuthenticatedUser, targetId: string) {
    const target = await this.findTarget(actor, targetId);
    if (target.userId !== actor.userId && !oversees(actor, target.user)) {
      throw new NotFoundException('Target not found');
    }

    const days = await this.countDays(target);
    const last = lastCountedDay(target);
    const [entries, reports] = await Promise.all([
      this.prisma.targetProgressEntry.findMany({
        where: { targetId: target.id },
        include: { leads: { select: { lead: { select: LEAD_SUMMARY } } } },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      }),
      TARGET_REPORT_KEYS[target.metric].length > 0 && last
        ? this.prisma.attendance.findMany({
            where: { userId: target.userId, date: { gte: target.startDate, lte: last } },
            select: { date: true, workedLeads: { select: { lead: { select: LEAD_SUMMARY } }, orderBy: { createdAt: 'asc' } } },
            orderBy: { date: 'desc' },
          })
        : Promise.resolve([]),
    ]);

    return {
      ...this.toProgress(target, days),
      days,
      entries: entries.map((e) => ({
        id: e.id,
        date: toDateKey(e.date),
        amount: e.amount,
        note: e.note,
        createdAt: e.createdAt,
        leads: e.leads.map((l) => l.lead),
      })),
      reportLeads: reports
        .filter((r) => r.workedLeads.length > 0)
        .map((r) => ({ date: toDateKey(r.date), leads: r.workedLeads.map((w) => w.lead) })),
    };
  }

  // -------------------------------------------------------------------------
  // Employee: "Add progress"
  // -------------------------------------------------------------------------

  /**
   * The employee adds the leads they worked on (and a note) to one of their
   * own targets for today. For Calls and Sales amount targets they also enter
   * how many / how much; the others the CRM counts itself.
   */
  async addProgress(actor: AuthenticatedUser, targetId: string, dto: AddTargetProgressDto) {
    const target = await this.findTarget(actor, targetId);
    if (target.userId !== actor.userId) {
      throw new ForbiddenException('You can only add progress to your own targets');
    }

    const today = businessDateOnly();
    if (today < target.startDate || today > target.endDate) {
      throw new BadRequestException("This target isn't running today, so progress can't be added to it");
    }

    const takesAmount = TARGET_AMOUNT_METRICS.includes(target.metric);
    if (takesAmount && !dto.amount) {
      throw new BadRequestException(
        target.metric === TargetMetric.SALES_AMOUNT ? 'Enter the amount sold (in ₹)' : 'Enter how many calls you made',
      );
    }
    if (!takesAmount && dto.amount !== undefined) {
      throw new BadRequestException(
        `${TARGET_METRIC_LABELS[target.metric]} are counted by the CRM — just pick the leads you worked on`,
      );
    }

    const leadIds = [...new Set(dto.leadIds)];
    const visible = await this.prisma.lead.count({
      where: { id: { in: leadIds }, organizationId: actor.organizationId, ...leadVisibilityWhere(actor) },
    });
    if (visible !== leadIds.length) {
      throw new BadRequestException('One or more of the selected leads do not exist or are not yours');
    }

    await this.prisma.targetProgressEntry.create({
      data: {
        organizationId: actor.organizationId,
        targetId: target.id,
        date: today,
        amount: takesAmount ? dto.amount : null,
        note: dto.note || null,
        leads: { create: leadIds.map((leadId) => ({ leadId })) },
      },
    });
    return this.getDetail(actor, target.id);
  }

  // -------------------------------------------------------------------------
  // Admin / Manager: warnings and alerts
  // -------------------------------------------------------------------------

  /** Sends the employee a warning notification about one of their targets. */
  async warn(actor: AuthenticatedUser, targetId: string, dto: WarnTargetDto): Promise<TargetProgress> {
    const target = await this.findTarget(actor, targetId);
    await this.assertCanManageEmployee(actor, target.userId);

    const sender = await this.prisma.user.findUniqueOrThrow({
      where: { id: actor.userId },
      select: { firstName: true, lastName: true },
    });
    const progress = await this.progressFor(target);
    const label = TARGET_METRIC_LABELS[target.metric].toLowerCase();
    const done = `${formatTargetValue(target.metric, progress.actualValue)} of ${formatTargetValue(target.metric, target.targetValue)} done · ${progress.periodLabel}`;

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.notification.create({
        data: {
          organizationId: target.organizationId,
          userId: target.userId,
          type: NotificationType.TARGET_WARNING,
          title: `Warning from ${fullName(sender)}: your ${label} target`,
          message: dto.message ? `${dto.message} (${done})` : `Your ${label} target is not on track — please catch up. (${done})`,
        },
      }),
      this.prisma.target.update({ where: { id: target.id }, data: { lastWarnedAt: now } }),
    ]);
    return { ...progress, lastWarnedAt: now };
  }

  /**
   * Tells the employee, whoever set the target, their direct manager and the
   * MD / system admins that a target is falling behind (half-way) or was
   * missed (period over).
   */
  async sendAlert(kind: 'BEHIND' | 'MISSED', target: TargetWithPeople, progress: TargetProgress): Promise<void> {
    const admins = await this.prisma.user.findMany({
      where: { organizationId: target.organizationId, role: UserRole.ADMIN, isActive: true, isDeleted: false },
      select: { id: true },
    });
    const others = new Set([target.setById, ...admins.map((a) => a.id)]);
    if (target.user.managerId) others.add(target.user.managerId);
    others.delete(target.userId);

    const label = TARGET_METRIC_LABELS[target.metric].toLowerCase();
    const done = `${formatTargetValue(target.metric, progress.actualValue)} of ${formatTargetValue(target.metric, target.targetValue)} done`;
    const message =
      kind === 'BEHIND'
        ? `${done} so far for ${progress.periodLabel} — half the time has gone.`
        : `${done} for ${progress.periodLabel}.`;
    const type = kind === 'BEHIND' ? NotificationType.TARGET_BEHIND : NotificationType.TARGET_MISSED;

    await this.prisma.notification.createMany({
      data: [
        {
          organizationId: target.organizationId,
          userId: target.userId,
          type,
          title: kind === 'BEHIND' ? `You're falling behind on your ${label} target` : `You missed your ${label} target`,
          message,
        },
        ...[...others].map((userId) => ({
          organizationId: target.organizationId,
          userId,
          type,
          title:
            kind === 'BEHIND'
              ? `${progress.fullName} is falling behind on their ${label} target`
              : `${progress.fullName} missed their ${label} target`,
          message,
        })),
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Counting
  // -------------------------------------------------------------------------

  async progressFor(target: TargetWithPeople, now = new Date()): Promise<TargetProgress> {
    return this.toProgress(target, await this.countDays(target, now), now);
  }

  /**
   * Day by day, from the first day to today (or the last day, if it's over).
   * Each day counts the higher of the check-out report's number and what the
   * CRM recorded that day — never both, so nothing is counted twice:
   *
   *   CALLS          report "Total outgoing calls"  vs  calls added with "Add progress"
   *   SITE_VISITS    report "Site visits completed" vs  site visits saved on leads
   *   MEETINGS       report client + broker meetings vs meetings logged as activities
   *   NEW_LEADS      report "New leads generated"   vs  leads they added (not Excel uploads)
   *   BOOKINGS       report "Deals / bookings closed" vs their leads converted
   *   CONVERSIONS    their leads converted (no report counter)
   *   SALES_AMOUNT   rupees added with "Add progress" (no report counter)
   */
  async countDays(target: Target, now = new Date()): Promise<TargetDay[]> {
    const last = lastCountedDay(target, now);
    if (!last) return [];

    const from = dayStartInstant(target.startDate);
    const to = periodEndInstant(last);
    const report = new Map<string, number>();
    const recorded = new Map<string, number>();
    const add = (map: Map<string, number>, key: string, n: number) => map.set(key, (map.get(key) ?? 0) + n);
    const dayOf = (instant: Date) => toDateKey(businessDateOnly(instant));

    if (TARGET_REPORT_KEYS[target.metric].length > 0) {
      const rows = await this.prisma.attendance.findMany({
        where: { userId: target.userId, date: { gte: target.startDate, lte: last } },
        select: { date: true, checkOutCounts: true },
      });
      for (const row of rows) add(report, toDateKey(row.date), reportValueFor(target.metric, row.checkOutCounts));
    }

    const inRange = { gte: from, lt: to };
    switch (target.metric) {
      case TargetMetric.CALLS:
      case TargetMetric.SALES_AMOUNT: {
        const entries = await this.prisma.targetProgressEntry.findMany({
          where: { targetId: target.id, date: { gte: target.startDate, lte: last } },
          select: { date: true, amount: true },
        });
        for (const e of entries) add(recorded, toDateKey(e.date), e.amount ?? 0);
        break;
      }
      case TargetMetric.SITE_VISITS: {
        const visits = await this.prisma.leadSiteVisit.findMany({
          where: { organizationId: target.organizationId, createdById: target.userId, visitedAt: inRange },
          select: { visitedAt: true },
        });
        for (const v of visits) add(recorded, dayOf(v.visitedAt), 1);
        break;
      }
      case TargetMetric.MEETINGS: {
        const meetings = await this.prisma.employeeActivity.findMany({
          where: { userId: target.userId, type: EmployeeActivityType.MEETING, occurredAt: inRange },
          select: { occurredAt: true },
        });
        for (const m of meetings) add(recorded, dayOf(m.occurredAt), 1);
        break;
      }
      case TargetMetric.NEW_LEADS: {
        // Leads they added themselves — from the lead's history, since a lead
        // doesn't store its creator. Excel uploads aren't leads generated.
        const created = await this.prisma.leadActivityLog.findMany({
          where: {
            type: LeadActivityType.CREATED,
            performedById: target.userId,
            createdAt: inRange,
            lead: {
              organizationId: target.organizationId,
              OR: [{ intakeChannel: null }, { intakeChannel: { not: LeadIntakeChannel.BULK_UPLOAD } }],
            },
          },
          select: { createdAt: true },
        });
        for (const c of created) add(recorded, dayOf(c.createdAt), 1);
        break;
      }
      case TargetMetric.BOOKINGS:
      case TargetMetric.CONVERSIONS: {
        // When it converted, not when the lead was last edited — and only if it still is.
        const leads = await this.prisma.lead.findMany({
          where: {
            organizationId: target.organizationId,
            assignedToId: target.userId,
            status: LeadStatus.CONVERTED,
            convertedAt: inRange,
          },
          select: { convertedAt: true },
        });
        for (const l of leads) if (l.convertedAt) add(recorded, dayOf(l.convertedAt), 1);
        break;
      }
    }

    return businessDaysBetween(target.startDate, last).map((day) => {
      const key = toDateKey(day);
      const fromReport = report.get(key) ?? 0;
      const fromCrm = recorded.get(key) ?? 0;
      return { date: key, fromReport, recorded: fromCrm, counted: Math.max(fromReport, fromCrm) };
    });
  }

  toProgress(target: TargetWithPeople, days: TargetDay[], now = new Date()): TargetProgress {
    const actualValue = days.reduce((sum, d) => sum + d.counted, 0);
    const today = businessDateOnly(now);

    let status: TargetStatus;
    if (target.startDate > today) status = 'UPCOMING';
    else if (actualValue >= target.targetValue) status = 'COMPLETED';
    else if (periodEndInstant(target.endDate) <= now) status = 'NOT_COMPLETED';
    else status = 'IN_PROGRESS';

    return {
      id: target.id,
      userId: target.userId,
      fullName: fullName(target.user),
      role: target.user.role,
      metric: target.metric,
      periodType: target.periodType,
      startDate: toDateKey(target.startDate),
      endDate: toDateKey(target.endDate),
      periodLabel: formatTargetPeriod(target.periodType, target.startDate, target.endDate),
      targetValue: target.targetValue,
      actualValue,
      percent: Math.round((actualValue / target.targetValue) * 100),
      status,
      behind:
        status === 'IN_PROGRESS' &&
        now >= periodMidpoint(target.startDate, target.endDate) &&
        actualValue * 2 < target.targetValue,
      setBy: { id: target.setBy.id, fullName: fullName(target.setBy) },
      lastWarnedAt: target.lastWarnedAt,
    };
  }

  // -------------------------------------------------------------------------
  // Access
  // -------------------------------------------------------------------------

  private async findTarget(actor: AuthenticatedUser, targetId: string): Promise<TargetWithPeople> {
    const target = await this.prisma.target.findFirst({
      where: { id: targetId, organizationId: actor.organizationId },
      include: TARGET_INCLUDE,
    });
    if (!target) throw new NotFoundException('Target not found');
    return target;
  }

  private teamMembers(actor: AuthenticatedUser) {
    if (!hasPermission(actor, 'targets.set') && !hasPermission(actor, 'reports.view')) {
      throw new ForbiddenException("You don't have access to your team's targets");
    }
    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        AND: [teamMembersWhere(actor), TARGETABLE_WHERE],
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        role: true,
        managerId: true,
        designation: { select: { code: true, name: true, level: true } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
  }

  /**
   * Setting, changing, deleting and warning about a target: `targets.set`, and
   * the person strictly below the caller (anyone in the hierarchy for an
   * org-wide caller). Never your own targets.
   */
  private async assertCanManageEmployee(actor: AuthenticatedUser, employeeId: string) {
    if (!hasPermission(actor, 'targets.set')) {
      throw new ForbiddenException("You don't have permission to manage targets");
    }

    const employee = await this.prisma.user.findFirst({
      where: {
        id: employeeId,
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        AND: [TARGETABLE_WHERE],
      },
    });
    if (!employee || !oversees(actor, employee)) {
      throw new NotFoundException('Employee not found in your team');
    }
    return employee;
  }

  private periodFromDto(dto: SetTargetDto): { periodType: TargetPeriodType; startDate: Date; endDate: Date } {
    if (!dto.periodType) {
      // The older monthly form.
      if (dto.periodYear === undefined || dto.periodMonth === undefined) {
        throw new BadRequestException('Choose the period: periodType (DAY, WEEK, MONTH or CUSTOM) and startDate');
      }
      const first = new Date(Date.UTC(dto.periodYear, dto.periodMonth - 1, 1));
      return { periodType: TargetPeriodType.MONTH, ...resolveTargetPeriod(TargetPeriodType.MONTH, first) };
    }

    const start = parseDateOnly(dto.startDate);
    if (!start) throw new BadRequestException('startDate is required (a date like 2026-11-26)');

    let end: Date | null = null;
    if (dto.periodType === TargetPeriodType.CUSTOM) {
      end = parseDateOnly(dto.endDate);
      if (!end) throw new BadRequestException('endDate is required for a custom period (a date like 2026-11-30)');
      if (end < start) throw new BadRequestException('endDate cannot be before startDate');
      if (daysInclusive(start, end) > MAX_TARGET_PERIOD_DAYS) {
        throw new BadRequestException(`A custom period can be at most ${MAX_TARGET_PERIOD_DAYS} days`);
      }
    }
    return { periodType: dto.periodType, ...resolveTargetPeriod(dto.periodType, start, end) };
  }
}

/** The last day counted so far: today, or the last day if the period is over. Null before it starts. */
function lastCountedDay(target: Pick<Target, 'startDate' | 'endDate'>, now = new Date()): Date | null {
  const today = businessDateOnly(now);
  if (target.startDate > today) return null;
  return target.endDate < today ? target.endDate : today;
}

const overlapping = (range: { from: Date; to: Date }): Prisma.TargetWhereInput => ({
  startDate: { lte: range.to },
  endDate: { gte: range.from },
});

/** Parses the optional ?from=&to= of the target lists; defaults to the current business month. */
export function parseTargetRange(from?: string, to?: string): { from: Date; to: Date } {
  const month = resolveTargetPeriod(TargetPeriodType.MONTH, businessDateOnly());
  const start = from ? parseDateOnly(from) : month.startDate;
  const end = to ? parseDateOnly(to) : from ? start : month.endDate;
  if (!start) throw new BadRequestException('from must be a date like 2026-11-01');
  if (!end) throw new BadRequestException('to must be a date like 2026-11-30');
  if (end < start) throw new BadRequestException('to cannot be before from');
  if (end > addDays(start, 400)) throw new BadRequestException('The date range can be at most 400 days');
  return { from: start, to: end };
}
