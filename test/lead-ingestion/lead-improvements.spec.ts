import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TaskStatus, TaskType, UserRole } from '@prisma/client';
import { toTitleCase } from '../../src/common/utils/text.util';
import { reminderRows } from '../../src/modules/tasks/utils/task-reminders.util';
import { hasFullLeadAccess, leadReadableWhere } from '../../src/common/utils/lead-scope.util';
import { LeadAutoTasksService } from '../../src/modules/lead-ingestion/services/lead-auto-tasks.service';

type Row = Record<string, any>;

const actor = (role: UserRole, userId = 'me') => ({ userId, role, organizationId: 'org-1', email: `${userId}@x.test` }) as never;

describe('toTitleCase (project locations)', () => {
  it('capitalises each word and tidies spaces, like Postgres initcap', () => {
    assert.equal(toTitleCase('  KANADIA   indore '), 'Kanadia Indore');
    assert.equal(toTitleCase('ujjain'), 'Ujjain');
    assert.equal(toTitleCase('ujjain-dewas road'), 'Ujjain-Dewas Road');
    assert.equal(toTitleCase('2nd stage, vijay nagar'), '2nd Stage, Vijay Nagar');
  });
});

describe('reminderRows', () => {
  it('defaults to 1 day, 6 hours and 3 hours before, plus the due time', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const due = new Date('2026-12-20T10:00:00Z');
    const rows = reminderRows('t1', due, undefined, now);
    assert.deepEqual(
      rows.map((r) => r.offsetMinutes),
      [1440, 360, 180, 0],
    );
  });

  it('skips reminder times already past', () => {
    const now = new Date('2026-12-20T08:00:00Z');
    const due = new Date('2026-12-20T10:00:00Z');
    assert.deepEqual(
      reminderRows('t1', due, undefined, now).map((r) => r.offsetMinutes),
      [0],
    );
  });
});

describe('lead access', () => {
  it('a Manager works on their own and their team’s leads only', () => {
    const m = actor(UserRole.MANAGER);
    assert.equal(hasFullLeadAccess(m, { assignedToId: 'me', assignedTo: { managerId: null } }), true);
    assert.equal(hasFullLeadAccess(m, { assignedToId: 'x', assignedTo: { managerId: 'me' } }), true);
    assert.equal(hasFullLeadAccess(m, { assignedToId: 'other-manager', assignedTo: { managerId: null } }), false);
  });

  it('Admins read every lead; others also read handed-over and extra-project leads', () => {
    assert.deepEqual(leadReadableWhere(actor(UserRole.ADMIN)), {});
    const where = leadReadableWhere(actor(UserRole.PRESALES)) as Row;
    assert.equal(where.OR.length, 3);
    assert.deepEqual(where.OR[0], { assignedToId: 'me' });
    assert.deepEqual(where.OR[1], { handovers: { some: { userId: 'me' } } });
  });
});

/** Just enough of PrismaService for LeadAutoTasksService. */
class FakePrisma {
  tasks: Row[] = [];
  reminders: Row[] = [];
  notifications: Row[] = [];

  private matches(t: Row, where: Row) {
    return (
      (where.leadId === undefined ||
        (typeof where.leadId === 'string' ? t.leadId === where.leadId : where.leadId.in.includes(t.leadId))) &&
      (where.taskType === undefined || t.taskType === where.taskType) &&
      (where.autoFromLead === undefined || t.autoFromLead === where.autoFromLead) &&
      (where.status === undefined || t.status === where.status) &&
      (where.id === undefined || (typeof where.id === 'string' ? t.id === where.id : where.id.in.includes(t.id)))
    );
  }

  task = {
    findFirst: async ({ where }: { where: Row }) => {
      const t = this.tasks.filter((x) => this.matches(x, where)).at(-1);
      return t ? { ...t, reminders: this.reminders.filter((r) => r.taskId === t.id) } : null;
    },
    findMany: async ({ where }: { where: Row }) => this.tasks.filter((x) => this.matches(x, where)),
    create: async ({ data }: { data: Row }) => {
      const t = { id: `task-${this.tasks.length + 1}`, status: TaskStatus.PENDING, ...data };
      this.tasks.push(t);
      return t;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const t = this.tasks.find((x) => x.id === where.id)!;
      Object.assign(t, data);
      return t;
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const hit = this.tasks.filter((x) => this.matches(x, where));
      hit.forEach((t) => Object.assign(t, data));
      return { count: hit.length };
    },
  };
  taskReminder = {
    createMany: async ({ data }: { data: Row[] }) => {
      this.reminders.push(...data.map((r) => ({ firedAt: null, ...r })));
      return { count: data.length };
    },
    deleteMany: async ({ where }: { where: Row }) => {
      const ids: string[] = typeof where.taskId === 'string' ? [where.taskId] : where.taskId.in;
      this.reminders = this.reminders.filter((r) => !(ids.includes(r.taskId) && r.firedAt === null));
      return {};
    },
  };
  notification = {
    create: async ({ data }: { data: Row }) => {
      this.notifications.push(data);
      return data;
    },
  };
}

const LEAD = {
  id: 'lead-1',
  organizationId: 'org-1',
  fullName: 'Ravi Kumar',
  phone: '9800000001',
  leadNumber: 42,
  assignedToId: 'exec-1',
};
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000);

describe('LeadAutoTasksService', () => {
  it('puts a follow-up a Manager sets into the assignee’s To-Do, with default reminders and a notice', async () => {
    const prisma = new FakePrisma();
    const service = new LeadAutoTasksService(prisma as never);
    const due = inDays(5);

    await service.sync(TaskType.FOLLOW_UP, LEAD, 'manager-1', due);

    assert.equal(prisma.tasks.length, 1);
    const task = prisma.tasks[0];
    assert.equal(task.userId, 'exec-1');
    assert.equal(task.createdById, 'manager-1');
    assert.equal(task.autoFromLead, true);
    assert.equal(task.title, 'Follow up with Ravi Kumar');
    assert.equal(task.description, 'LD-000042 · 9800000001');
    assert.deepEqual(
      prisma.reminders.map((r) => r.offsetMinutes),
      [1440, 360, 180, 0],
    );
    assert.equal(prisma.notifications.length, 1);
    assert.equal(prisma.notifications[0].userId, 'exec-1');
  });

  it('keeps it in the setter’s own To-Do (no notice) when they set it on their own lead', async () => {
    const prisma = new FakePrisma();
    await new LeadAutoTasksService(prisma as never).sync(TaskType.FOLLOW_UP, LEAD, 'exec-1', inDays(2), [60]);
    assert.equal(prisma.tasks[0].userId, 'exec-1');
    assert.equal(prisma.notifications.length, 0);
    assert.deepEqual(
      prisma.reminders.map((r) => r.offsetMinutes),
      [60, 0],
    );
  });

  it('moves the same task when the date changes, keeping its reminder choice', async () => {
    const prisma = new FakePrisma();
    const service = new LeadAutoTasksService(prisma as never);
    await service.sync(TaskType.FOLLOW_UP, LEAD, 'exec-1', inDays(2), [60]);
    const later = inDays(9);
    await service.sync(TaskType.FOLLOW_UP, LEAD, 'exec-1', later);

    assert.equal(prisma.tasks.length, 1);
    assert.equal(prisma.tasks[0].dueAt.getTime(), later.getTime());
    assert.deepEqual(
      prisma.reminders.map((r) => [r.offsetMinutes, r.remindAt.getTime()]),
      [
        [60, later.getTime() - 60 * 60_000],
        [0, later.getTime()],
      ],
    );
  });

  it('cancels the task when the date is cleared, completes the visit task, and follows the lead to a new owner', async () => {
    const prisma = new FakePrisma();
    const service = new LeadAutoTasksService(prisma as never);
    await service.sync(TaskType.FOLLOW_UP, LEAD, 'exec-1', inDays(2));
    await service.sync(TaskType.SITE_VISIT, LEAD, 'exec-1', inDays(3));

    await service.moveToAssignee(['lead-1'], 'exec-2');
    assert.deepEqual(
      prisma.tasks.map((t) => t.userId),
      ['exec-2', 'exec-2'],
    );

    await service.complete('lead-1', TaskType.SITE_VISIT);
    await service.sync(TaskType.FOLLOW_UP, LEAD, 'exec-1', null);
    assert.deepEqual(
      prisma.tasks.map((t) => [t.taskType, t.status]),
      [
        [TaskType.FOLLOW_UP, TaskStatus.CANCELLED],
        [TaskType.SITE_VISIT, TaskStatus.COMPLETED],
      ],
    );
    assert.equal(prisma.reminders.length, 0);
  });

  it('cancelAll closes every open auto task of the lead', async () => {
    const prisma = new FakePrisma();
    const service = new LeadAutoTasksService(prisma as never);
    await service.sync(TaskType.FOLLOW_UP, LEAD, 'exec-1', inDays(2));
    await service.sync(TaskType.SITE_VISIT, LEAD, 'exec-1', inDays(3));
    await service.cancelAll('lead-1');
    assert.ok(prisma.tasks.every((t) => t.status === TaskStatus.CANCELLED));
  });
});
