import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { NotificationType, TargetMetric, TargetPeriodType, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { businessDateOnly } from '../../src/common/utils/business-date.util';
import {
  formatTargetPeriod,
  metricsFedByCounts,
  parseDateOnly,
  periodMidpoint,
  reportValueFor,
  resolveTargetPeriod,
  toDateKey,
} from '../../src/modules/employee-management/constants/target.constants';
import { TargetsService, parseTargetRange } from '../../src/modules/employee-management/services/targets.service';
import { TargetAlertsService } from '../../src/modules/employee-management/services/target-alerts.service';
import { normaliseWorkReportCounts } from '../../src/modules/employee-management/constants/work-report.constants';

type Row = Record<string, any>;
const day = (s: string) => parseDateOnly(s)!;
const agent: AuthenticatedUser = { userId: 'agent-1', role: UserRole.AGENT, organizationId: 'org-1', email: 'a@test.dev' };
const admin: AuthenticatedUser = { userId: 'admin-1', role: UserRole.ADMIN, organizationId: 'org-1', email: 'ad@test.dev' };

function target(overrides: Row = {}): Row {
  return {
    id: 't-1',
    organizationId: 'org-1',
    userId: 'agent-1',
    metric: TargetMetric.CALLS,
    targetValue: 100,
    periodType: TargetPeriodType.DAY,
    startDate: day('2026-11-26'),
    endDate: day('2026-11-26'),
    setById: 'admin-1',
    behindCheckedAt: null,
    missedCheckedAt: null,
    lastWarnedAt: null,
    user: { id: 'agent-1', firstName: 'Asha', lastName: 'Agent', role: UserRole.AGENT, managerId: null, isActive: true, isDeleted: false },
    setBy: { id: 'admin-1', firstName: 'Anil', lastName: 'Admin' },
    ...overrides,
  };
}

/** A prisma fake holding check-out reports, "Add progress" entries and site visits. */
function makePrisma(data: { reports?: Row[]; entries?: Row[]; visits?: Row[]; targets?: Row[] } = {}) {
  const state = { notifications: [] as Row[], entriesCreated: [] as Row[], updates: [] as Row[], targets: data.targets ?? [] };
  const inDays = (d: Date, where: Row) => d >= where.gte && d <= where.lte;
  const prisma: any = {
    attendance: {
      findMany: async ({ where }: Row) => (data.reports ?? []).filter((r) => inDays(r.date, where.date)),
    },
    targetProgressEntry: {
      findMany: async ({ where }: Row) => (data.entries ?? []).filter((e) => inDays(e.date, where.date)),
      create: async ({ data: d }: Row) => {
        state.entriesCreated.push(d);
        return { id: 'e-1', ...d };
      },
    },
    leadSiteVisit: {
      findMany: async ({ where }: Row) =>
        (data.visits ?? []).filter((v) => v.visitedAt >= where.visitedAt.gte && v.visitedAt < where.visitedAt.lt),
    },
    lead: { count: async ({ where }: Row) => where.id.in.length },
    user: {
      findMany: async () => [{ id: 'admin-1' }, { id: 'admin-2' }],
      findUniqueOrThrow: async () => ({ firstName: 'Anil', lastName: 'Admin' }),
      findFirst: async ({ where }: Row) => (where.id === 'agent-1' ? { id: 'agent-1' } : null),
    },
    target: {
      findFirst: async ({ where }: Row) => state.targets.find((t) => t.id === where.id) ?? null,
      findMany: async () => state.targets,
      update: async ({ data: d }: Row) => d,
      updateMany: async ({ where, data: d }: Row) => {
        const t = state.targets.find((x) => x.id === where.id);
        const field = Object.keys(where).find((k) => k !== 'id')!;
        if (!t || t[field] !== null) return { count: 0 };
        Object.assign(t, d);
        state.updates.push(d);
        return { count: 1 };
      },
    },
    notification: {
      create: async ({ data: d }: Row) => state.notifications.push(d),
      createMany: async ({ data: d }: Row) => state.notifications.push(...d),
    },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  };
  return { prisma, state };
}

describe('target periods', () => {
  it('turns a period type and a day into the days it covers', () => {
    const thu = day('2026-11-26');
    const keys = (p: { startDate: Date; endDate: Date }) => [toDateKey(p.startDate), toDateKey(p.endDate)];
    assert.deepEqual(keys(resolveTargetPeriod(TargetPeriodType.DAY, thu)), ['2026-11-26', '2026-11-26']);
    assert.deepEqual(keys(resolveTargetPeriod(TargetPeriodType.WEEK, thu)), ['2026-11-23', '2026-11-29']);
    assert.deepEqual(keys(resolveTargetPeriod(TargetPeriodType.WEEK, day('2026-11-29'))), ['2026-11-23', '2026-11-29']);
    assert.deepEqual(keys(resolveTargetPeriod(TargetPeriodType.MONTH, thu)), ['2026-11-01', '2026-11-30']);
    assert.deepEqual(keys(resolveTargetPeriod(TargetPeriodType.MONTH, day('2027-02-10'))), ['2027-02-01', '2027-02-28']);
    assert.deepEqual(keys(resolveTargetPeriod(TargetPeriodType.CUSTOM, thu, day('2026-12-05'))), ['2026-11-26', '2026-12-05']);
  });

  it('checks a one-day target at 3 PM and longer ones half-way', () => {
    // 3 PM IST is 09:30 UTC.
    assert.equal(periodMidpoint(day('2026-11-26'), day('2026-11-26')).toISOString(), '2026-11-26T09:30:00.000Z');
    // Mon 00:00 IST to the next Mon 00:00 IST → half-way is Thu 12:00 IST.
    assert.equal(periodMidpoint(day('2026-11-23'), day('2026-11-29')).toISOString(), '2026-11-26T06:30:00.000Z');
  });

  it('labels periods for people', () => {
    assert.equal(formatTargetPeriod(TargetPeriodType.MONTH, day('2026-11-01'), day('2026-11-30')), 'November 2026');
    assert.match(formatTargetPeriod(TargetPeriodType.WEEK, day('2026-11-23'), day('2026-11-29')), /^week of 23 Nov 2026$/);
  });

  it('rejects bad dates and backwards ranges', () => {
    assert.equal(parseDateOnly('2026-02-30'), null);
    assert.equal(parseDateOnly('26/11/2026'), null);
    assert.throws(() => parseTargetRange('2026-11-30', '2026-11-01'), BadRequestException);
    const r = parseTargetRange('2026-11-05');
    assert.equal(toDateKey(r.to), '2026-11-05');
  });
});

describe('which check-out counters feed which target', () => {
  it('maps the report counters onto target types', () => {
    const counts = normaliseWorkReportCounts({ outgoingCalls: 18, clientMeetings: 2, brokerMeetings: 1, realtorConnections: 4 });
    assert.deepEqual(metricsFedByCounts(counts).sort(), ['CALLS', 'MEETINGS']);
    assert.equal(reportValueFor(TargetMetric.CALLS, counts), 18);
    assert.equal(reportValueFor(TargetMetric.MEETINGS, counts), 3);
    assert.equal(reportValueFor(TargetMetric.SALES_AMOUNT, counts), 0);
    assert.equal(reportValueFor(TargetMetric.CALLS, null), 0);
  });
});

describe('TargetsService counting', () => {
  const now = new Date('2026-11-26T12:00:00.000Z'); // 5:30 PM IST on the 26th

  it('adds the check-out report to the target — 18 calls of 100', async () => {
    const { prisma } = makePrisma({ reports: [{ date: day('2026-11-26'), checkOutCounts: { outgoingCalls: 18 } }] });
    const progress = await new TargetsService(prisma).progressFor(target() as any, now);
    assert.equal(progress.actualValue, 18);
    assert.equal(progress.percent, 18);
    assert.equal(progress.status, 'IN_PROGRESS');
    assert.equal(progress.behind, true); // past 3 PM with less than half done
  });

  it('takes the higher of the report and "Add progress" for each day — never both', async () => {
    const t = target({ periodType: TargetPeriodType.WEEK, startDate: day('2026-11-23'), endDate: day('2026-11-29') });
    const { prisma } = makePrisma({
      reports: [
        { date: day('2026-11-24'), checkOutCounts: { outgoingCalls: 18 } },
        { date: day('2026-11-25'), checkOutCounts: { outgoingCalls: 5 } },
      ],
      entries: [
        { date: day('2026-11-24'), amount: 10 },
        { date: day('2026-11-25'), amount: 6 },
        { date: day('2026-11-25'), amount: 6 },
        { date: day('2026-11-26'), amount: 7 },
      ],
    });
    const days = await new TargetsService(prisma).countDays(t as any, now);
    assert.deepEqual(
      days.map((d) => [d.date, d.counted]),
      [
        ['2026-11-23', 0],
        ['2026-11-24', 18], // report 18 vs added 10
        ['2026-11-25', 12], // report 5 vs added 6 + 6
        ['2026-11-26', 7], // no report yet today
      ],
    );
  });

  it('counts site visits saved on leads by the business day they happened', async () => {
    const t = target({ metric: TargetMetric.SITE_VISITS, targetValue: 3 });
    const { prisma } = makePrisma({
      visits: [
        { visitedAt: new Date('2026-11-25T19:00:00.000Z') }, // 26th, 00:30 IST
        { visitedAt: new Date('2026-11-26T10:00:00.000Z') },
        { visitedAt: new Date('2026-11-26T19:00:00.000Z') }, // 27th IST — not today
      ],
      reports: [{ date: day('2026-11-26'), checkOutCounts: { siteVisitsCompleted: 1 } }],
    });
    const progress = await new TargetsService(prisma).progressFor(t as any, now);
    assert.equal(progress.actualValue, 2);
  });

  it('marks a reached target completed and an over one not completed', async () => {
    const done = makePrisma({ reports: [{ date: day('2026-11-26'), checkOutCounts: { outgoingCalls: 120 } }] });
    assert.equal((await new TargetsService(done.prisma).progressFor(target() as any, now)).status, 'COMPLETED');

    const over = makePrisma();
    const yesterday = target({ startDate: day('2026-11-25'), endDate: day('2026-11-25') });
    assert.equal((await new TargetsService(over.prisma).progressFor(yesterday as any, now)).status, 'NOT_COMPLETED');

    const later = target({ startDate: day('2026-12-01'), endDate: day('2026-12-01') });
    assert.equal((await new TargetsService(over.prisma).progressFor(later as any, now)).status, 'UPCOMING');
  });
});

describe('TargetsService "Add progress" and warnings', () => {
  const today = businessDateOnly();

  it('needs a number for Calls, saves the leads, and only on your own running target', async () => {
    const running = target({ startDate: today, endDate: today });
    const { prisma, state } = makePrisma({ targets: [running] });
    const service = new TargetsService(prisma);
    service.getDetail = async () => ({}) as any;

    await assert.rejects(service.addProgress(agent, 't-1', { leadIds: ['lead-1'] }), /how many calls/);
    await service.addProgress(agent, 't-1', { leadIds: ['lead-1', 'lead-2'], amount: 12, note: 'Morning list' });
    assert.equal(state.entriesCreated[0].amount, 12);
    assert.deepEqual(state.entriesCreated[0].leads.create, [{ leadId: 'lead-1' }, { leadId: 'lead-2' }]);

    await assert.rejects(
      service.addProgress({ ...agent, userId: 'someone-else' }, 't-1', { leadIds: ['lead-1'], amount: 1 }),
      ForbiddenException,
    );
  });

  it("doesn't take a number for targets the CRM counts itself", async () => {
    const running = target({ metric: TargetMetric.SITE_VISITS, startDate: today, endDate: today });
    const { prisma } = makePrisma({ targets: [running] });
    await assert.rejects(new TargetsService(prisma).addProgress(agent, 't-1', { leadIds: ['lead-1'], amount: 3 }), /counted by the CRM/);
  });

  it('sends the employee a warning notification', async () => {
    const { prisma, state } = makePrisma({ targets: [target()] });
    const progress = await new TargetsService(prisma).warn(admin, 't-1', { message: 'Please catch up today.' });
    assert.ok(progress.lastWarnedAt);
    assert.equal(state.notifications[0].userId, 'agent-1');
    assert.equal(state.notifications[0].type, NotificationType.TARGET_WARNING);
    assert.match(state.notifications[0].message, /^Please catch up today\. \(/);
  });
});

describe('TargetAlertsService', () => {
  it('sends a missed alert once, to the employee, the setter and the Admins', async () => {
    const missed = target({ startDate: day('2026-11-25'), endDate: day('2026-11-25') });
    const { prisma, state } = makePrisma({
      targets: [missed],
      reports: [{ date: day('2026-11-25'), checkOutCounts: { outgoingCalls: 40 } }],
    });
    const alerts = new TargetAlertsService(prisma, new TargetsService(prisma));
    const now = new Date('2026-11-26T01:00:00.000Z');

    assert.equal(await alerts.checkMissed(now), 1);
    assert.deepEqual(state.notifications.map((n) => n.userId).sort(), ['admin-1', 'admin-2', 'agent-1']);
    assert.ok(state.notifications.every((n) => n.type === NotificationType.TARGET_MISSED));
    assert.match(state.notifications[0].message, /^40 of 100 done/);

    // The next run finds it already checked.
    assert.equal(await alerts.checkMissed(now), 0);
    assert.equal(state.notifications.length, 3);
  });

  it('sends nothing for a target that was reached', async () => {
    const reached = target({ startDate: day('2026-11-25'), endDate: day('2026-11-25') });
    const { prisma, state } = makePrisma({
      targets: [reached],
      reports: [{ date: day('2026-11-25'), checkOutCounts: { outgoingCalls: 100 } }],
    });
    const alerts = new TargetAlertsService(prisma, new TargetsService(prisma));
    assert.equal(await alerts.checkMissed(new Date('2026-11-26T01:00:00.000Z')), 0);
    assert.equal(state.notifications.length, 0);
    assert.ok(reached.missedCheckedAt);
  });

  it('waits for the half-way point before the falling-behind check', async () => {
    const { prisma, state } = makePrisma({ targets: [target()] });
    const alerts = new TargetAlertsService(prisma, new TargetsService(prisma));

    assert.equal(await alerts.checkBehind(new Date('2026-11-26T06:00:00.000Z')), 0); // 11:30 AM IST
    assert.equal(state.updates.length, 0);
    assert.equal(await alerts.checkBehind(new Date('2026-11-26T10:00:00.000Z')), 1); // 3:30 PM IST
    assert.ok(state.notifications.some((n) => n.type === NotificationType.TARGET_BEHIND && n.userId === 'agent-1'));
  });
});
