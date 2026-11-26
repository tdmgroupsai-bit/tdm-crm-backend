import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { AttendanceService } from '../../src/modules/employee-management/services/attendance.service';
import { CheckOutDto } from '../../src/modules/employee-management/dto/check-out.dto';
import {
  WORK_REPORT_KEYS,
  normaliseWorkReportCounts,
  totalOfWorkReportCounts,
} from '../../src/modules/employee-management/constants/work-report.constants';

const agent: AuthenticatedUser = { userId: 'agent-1', role: UserRole.AGENT, organizationId: 'org-1', email: 'a@test.dev' };

type Row = Record<string, any>;

/** A prisma fake with one checked-in attendance for today (and, optionally, targets running today). */
function makeService(attendance: Row | null, runningTargets = 0) {
  const state = { attendance: attendance ? { ...attendance } : null, updates: [] as Row[], targetQueries: [] as Row[] };
  const prisma: any = {
    attendance: {
      findUnique: async () => state.attendance,
      updateMany: async ({ where, data }: Row) => {
        if (!state.attendance || state.attendance.id !== where.id || state.attendance.checkOutAt) return { count: 0 };
        state.updates.push(data);
        state.attendance = { ...state.attendance, ...data };
        return { count: 1 };
      },
      findUniqueOrThrow: async () => ({ ...state.attendance, workedLeads: [] }),
    },
    lead: { count: async ({ where }: Row) => where.id.in.length },
    target: {
      count: async ({ where }: Row) => {
        state.targetQueries.push(where);
        return runningTargets;
      },
    },
    attendanceLead: { createMany: async () => ({ count: 0 }) },
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
  };
  return { service: new AttendanceService(prisma), state };
}

const CHECKED_IN = { id: 'att-1', userId: 'agent-1', checkInAt: new Date(), checkOutAt: null };

describe('work report counts', () => {
  it('has the 15 counters from the report form, each key unique', () => {
    assert.equal(WORK_REPORT_KEYS.length, 15);
    assert.equal(new Set(WORK_REPORT_KEYS).size, 15);
  });

  it('fills missing counters with 0 and accepts whole numbers', () => {
    const counts = normaliseWorkReportCounts({ outgoingCalls: 42, siteVisitsCompleted: 2 });
    assert.ok(counts);
    assert.equal(counts.outgoingCalls, 42);
    assert.equal(counts.siteVisitsCompleted, 2);
    assert.equal(counts.dealsClosed, 0);
    assert.equal(totalOfWorkReportCounts(counts), 44);
  });

  it('rejects unknown keys, negatives, decimals, text and huge numbers', () => {
    assert.equal(normaliseWorkReportCounts({ coffeeBreaks: 3 }), null);
    assert.equal(normaliseWorkReportCounts({ outgoingCalls: -1 }), null);
    assert.equal(normaliseWorkReportCounts({ outgoingCalls: 1.5 }), null);
    assert.equal(normaliseWorkReportCounts({ outgoingCalls: '5' }), null);
    assert.equal(normaliseWorkReportCounts({ outgoingCalls: 10000 }), null);
    assert.equal(normaliseWorkReportCounts([1, 2]), null);
    assert.equal(normaliseWorkReportCounts(null), null);
  });

  it('the DTO accepts counters without any text, and refuses bad counters', async () => {
    const ok = plainToInstance(CheckOutDto, { counts: { outgoingCalls: 5 } });
    assert.equal((await validate(ok)).length, 0);
    const bad = plainToInstance(CheckOutDto, { counts: { outgoingCalls: -5 } });
    assert.equal((await validate(bad)).length, 1);
  });
});

describe('AttendanceService.checkOut with a counter report', () => {
  it('saves the counters (all 15 keys) and no text', async () => {
    const { service, state } = makeService(CHECKED_IN);
    await service.checkOut(agent, { counts: { outgoingCalls: 30, notPickingCalls: 8, dealsClosed: 1 } });
    const saved = state.updates[0];
    assert.equal(saved.checkOutSummary, null);
    assert.equal(saved.checkOutCounts.outgoingCalls, 30);
    assert.equal(saved.checkOutCounts.notPickingCalls, 8);
    assert.equal(saved.checkOutCounts.newLeads, 0);
    assert.equal(Object.keys(saved.checkOutCounts).length, 15);
    assert.ok(saved.checkOutAt instanceof Date);
  });

  it('keeps the optional note next to the counters', async () => {
    const { service, state } = makeService(CHECKED_IN);
    await service.checkOut(agent, { summary: '  Met the Sharma family  ', counts: { clientMeetings: 1 } });
    assert.equal(state.updates[0].checkOutSummary, 'Met the Sharma family');
  });

  it('still accepts a text-only report and stores no counters', async () => {
    const { service, state } = makeService(CHECKED_IN);
    await service.checkOut(agent, { summary: 'Office day, training' });
    assert.equal(state.updates[0].checkOutSummary, 'Office day, training');
    assert.equal(state.updates[0].checkOutCounts, Prisma.DbNull);
  });

  it('refuses an empty report: all counters 0 and no note', async () => {
    const { service, state } = makeService(CHECKED_IN);
    await assert.rejects(
      service.checkOut(agent, { counts: { outgoingCalls: 0 } }),
      (e: unknown) => e instanceof BadRequestException,
    );
    await assert.rejects(service.checkOut(agent, { summary: '   ' }), (e: unknown) => e instanceof BadRequestException);
    await assert.rejects(service.checkOut(agent, {}), (e: unknown) => e instanceof BadRequestException);
    assert.equal(state.updates.length, 0);
  });

  it('refuses a second check-out and a check-out before check-in', async () => {
    const done = makeService({ ...CHECKED_IN, checkOutAt: new Date() });
    await assert.rejects(
      done.service.checkOut(agent, { counts: { outgoingCalls: 1 } }),
      (e: unknown) => e instanceof ConflictException,
    );
    const notIn = makeService({ ...CHECKED_IN, checkInAt: null });
    await assert.rejects(
      notIn.service.checkOut(agent, { counts: { outgoingCalls: 1 } }),
      (e: unknown) => e instanceof BadRequestException,
    );
  });

  it('needs the leads behind the counts when they go toward a target running today', async () => {
    const { service, state } = makeService(CHECKED_IN, 1);
    await assert.rejects(
      service.checkOut(agent, { counts: { outgoingCalls: 18 } }),
      (e: unknown) => e instanceof BadRequestException && /leads you worked on/.test(e.message),
    );
    assert.deepEqual(state.targetQueries[0].metric.in, ['CALLS']);
    assert.equal(state.updates.length, 0);

    // With the leads picked it goes through.
    await service.checkOut(agent, { counts: { outgoingCalls: 18 }, leadIds: ['lead-1'] });
    assert.equal(state.updates.length, 1);
  });

  it("doesn't ask for leads when no target uses the counts", async () => {
    const { service, state } = makeService(CHECKED_IN, 0);
    await service.checkOut(agent, { counts: { outgoingCalls: 18 } });
    assert.equal(state.updates.length, 1);

    // Counters that no target type adds up don't look for targets at all.
    const other = makeService(CHECKED_IN, 1);
    await other.service.checkOut(agent, { counts: { realtorConnections: 2 } });
    assert.equal(other.state.targetQueries.length, 0);
    assert.equal(other.state.updates.length, 1);
  });
});
