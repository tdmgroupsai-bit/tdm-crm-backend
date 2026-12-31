import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { LeaveStatus, NotificationType, UserRole } from '@prisma/client';
import type { AccessProfile, AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { DEFAULT_DESIGNATIONS } from '../../src/common/access/designations';
import { oversees, teamMembersWhere } from '../../src/modules/employee-management/utils/team-scope.util';
import { TargetsService } from '../../src/modules/employee-management/services/targets.service';
import { LeaveService } from '../../src/modules/employee-management/services/leave.service';
import { UserDeletionService } from '../../src/common/services/user-deletion.service';

type Row = Record<string, any>;

function profile(code: string, teamUserIds: string[], extra: Partial<AccessProfile> = {}): AccessProfile {
  const d = DEFAULT_DESIGNATIONS.find((x) => x.code === code)!;
  return {
    designationId: `d-${code}`,
    designationCode: code,
    designationName: d.name,
    level: d.level,
    permissions: [...d.permissions],
    isSystemAdmin: false,
    orgWide: d.permissions.includes('scope.org'),
    managerId: null,
    regionId: null,
    segmentId: null,
    teamUserIds,
    ...extra,
  };
}

const actor = (userId: string, access: AccessProfile, role: UserRole = UserRole.MANAGER): AuthenticatedUser => ({
  userId,
  email: `${userId}@x.test`,
  role,
  organizationId: 'org-1',
  access,
});

// MD(md) → RSH(rsh) → SSH(ssh) → SRM(srm) → SE(se)   — se is 3 levels below rsh.
//        → RSH(rsh2) → SSE(other)                      — another region.
const md = actor('md', profile('MD', ['md', 'rsh', 'ssh', 'srm', 'se', 'rsh2', 'other']), UserRole.ADMIN);
const rsh = actor('rsh', profile('RSH', ['rsh', 'ssh', 'srm', 'se'], { managerId: 'md' }));
const ssh = actor('ssh', profile('SSH', ['ssh', 'srm', 'se'], { managerId: 'rsh' }));
const srm = actor('srm', profile('SRM', ['srm', 'se'], { managerId: 'ssh' }));
const se = actor('se', profile('SE', ['se'], { managerId: 'srm' }), UserRole.AGENT);
const rsh2 = actor('rsh2', profile('RSH', ['rsh2', 'other'], { managerId: 'md' }));

const PEOPLE: Record<string, Row> = {
  md: { id: 'md', managerId: null, designation: 'MD' },
  rsh: { id: 'rsh', managerId: 'md', designation: 'RSH' },
  ssh: { id: 'ssh', managerId: 'rsh', designation: 'SSH' },
  srm: { id: 'srm', managerId: 'ssh', designation: 'SRM' },
  se: { id: 'se', managerId: 'srm', designation: 'SE' },
  rsh2: { id: 'rsh2', managerId: 'md', designation: 'RSH' },
  other: { id: 'other', managerId: 'rsh2', designation: 'SSE' },
};

/** A copy of the tree with every person active, named after their id; overrides per person. */
function people(overrides: Record<string, Row> = {}): Record<string, Row> {
  const out: Record<string, Row> = {};
  for (const [id, p] of Object.entries(PEOPLE)) {
    out[id] = {
      ...p,
      organizationId: 'org-1',
      firstName: id.toUpperCase(),
      lastName: 'Test',
      email: `${id}@x.test`,
      role: id === 'md' ? UserRole.ADMIN : ['se', 'other'].includes(id) ? UserRole.AGENT : UserRole.MANAGER,
      isActive: true,
      isDeleted: false,
      isSystemAdmin: false,
      ...overrides[id],
    };
  }
  return out;
}

describe('team scope (3 levels deep)', () => {
  it('a senior oversees everyone below them at any depth, never themself or another branch', () => {
    assert.equal(oversees(rsh, PEOPLE.se as any), true); // 3 levels down
    assert.equal(oversees(ssh, PEOPLE.se as any), true);
    assert.equal(oversees(rsh, PEOPLE.rsh as any), false);
    assert.equal(oversees(rsh, PEOPLE.other as any), false);
    assert.equal(oversees(se, PEOPLE.srm as any), false); // never upwards
    assert.equal(oversees(md, PEOPLE.other as any), true); // org-wide
  });

  it('team lists are the whole subtree minus the viewer; org-wide sees the org', () => {
    assert.deepEqual(teamMembersWhere(rsh), { id: { in: ['ssh', 'srm', 'se'] } });
    assert.deepEqual(teamMembersWhere(se), { id: { in: [] } });
    assert.deepEqual(teamMembersWhere(md), { id: { not: 'md' } });
  });

  it('keeps the legacy rule for actors without an access profile', () => {
    const manager: AuthenticatedUser = { userId: 'srm', email: 'm@x.test', role: UserRole.MANAGER, organizationId: 'org-1' };
    assert.deepEqual(teamMembersWhere(manager), { managerId: 'srm' });
    assert.equal(oversees(manager, PEOPLE.se as any), true);
    assert.equal(oversees(manager, { id: 'x', managerId: 'someone-else' }), false);
  });
});

describe('targets in a 3-level team', () => {
  function makeTargets(targets: Row[] = []) {
    const tree = people();
    const state = { deleted: [] as string[], memberWhere: null as Row | null };
    const prisma: any = {
      user: {
        findFirst: async ({ where }: Row) => {
          const p = tree[where.id];
          return p && p.isActive && !p.isDeleted ? p : null;
        },
        findMany: async ({ where }: Row) => {
          state.memberWhere = where;
          return [];
        },
      },
      target: {
        findFirst: async ({ where }: Row) => targets.find((t) => t.id === where.id) ?? null,
        findMany: async () => [],
        delete: async ({ where }: Row) => state.deleted.push(where.id),
      },
    };
    return { service: new TargetsService(prisma), state };
  }
  const targetFor = (userId: string) => ({ id: `t-${userId}`, organizationId: 'org-1', userId, user: PEOPLE[userId] });

  it('lets an RSH manage the target of an SE three levels below', async () => {
    const { service, state } = makeTargets([targetFor('se')]);
    assert.deepEqual(await service.deleteTarget(rsh, 't-se'), { deleted: true });
    assert.deepEqual(state.deleted, ['t-se']);
  });

  it("refuses someone else's branch, your own target, and designations without targets.set", async () => {
    const { service } = makeTargets([targetFor('other'), targetFor('ssh'), targetFor('se')]);
    await assert.rejects(service.deleteTarget(rsh, 't-other'), NotFoundException);
    await assert.rejects(service.deleteTarget(ssh, 't-ssh'), NotFoundException);
    await assert.rejects(service.deleteTarget(srm, 't-se'), ForbiddenException); // SRM has no targets.set
  });

  it('lets the MD manage anyone', async () => {
    const { service } = makeTargets([targetFor('other')]);
    assert.deepEqual(await service.deleteTarget(md, 't-other'), { deleted: true });
  });

  it("rolls the team view up over the whole subtree, and an SRM (reports.view) can see it", async () => {
    const { service, state } = makeTargets();
    await service.listTeam(rsh);
    assert.deepEqual(state.memberWhere!.AND[0], { id: { in: ['ssh', 'srm', 'se'] } });
    await service.listTeam(srm);
    assert.deepEqual(state.memberWhere!.AND[0], { id: { in: ['se'] } });
    await assert.rejects(service.listTeam(se), ForbiddenException);
  });
});

describe('leave routing', () => {
  function makeLeave(overrides: Record<string, Row> = {}, leaves: Row[] = []) {
    const tree = people(overrides);
    const state = { notifications: [] as Row[], updates: [] as Row[], leaves };
    const prisma: any = {
      user: {
        findUnique: async ({ where }: Row) => tree[where.id] ?? null,
      },
      leaveRequest: {
        create: async ({ data }: Row) => {
          const row = { id: `l-${state.leaves.length + 1}`, status: LeaveStatus.PENDING, ...data };
          state.leaves.push(row);
          return row;
        },
        findUnique: async ({ where }: Row) => {
          const l = state.leaves.find((x) => x.id === where.id);
          return l ? { ...l, user: tree[l.userId] } : null;
        },
        findMany: async ({ where }: Row) =>
          state.leaves
            .filter((l) => l.status === where.status && where.user.id.in.includes(l.userId))
            .map((l) => ({ ...l, user: tree[l.userId] })),
        update: async ({ where, data }: Row) => {
          state.updates.push({ id: where.id, ...data });
          return { ...state.leaves.find((x) => x.id === where.id), ...data };
        },
      },
      attendance: { upsert: async () => ({}) },
      notification: { create: async ({ data }: Row) => state.notifications.push(data) },
    };
    return { service: new LeaveService(prisma), state };
  }
  const day = '2026-12-31';
  const pending = (userId: string, id = `l-${userId}`) => ({
    id,
    organizationId: 'org-1',
    userId,
    status: LeaveStatus.PENDING,
    startDate: new Date(`${day}T00:00:00.000Z`),
    endDate: new Date(`${day}T00:00:00.000Z`),
  });

  it("goes to the applicant's direct manager and tells them", async () => {
    const { service, state } = makeLeave();
    await service.apply(se, { startDate: day, endDate: day, reason: 'Family function' } as any);
    assert.deepEqual(await service.resolveApprover('se'), { id: 'srm', firstName: 'SRM', lastName: 'Test', isDirectManager: true });
    assert.equal(state.notifications.length, 1);
    assert.equal(state.notifications[0].userId, 'srm');
    assert.equal(state.notifications[0].type, NotificationType.APPROVAL_REQUESTED);
  });

  it('skips an inactive manager — and an inactive one above them — to the next active senior', async () => {
    const { service, state } = makeLeave({ srm: { isActive: false }, ssh: { isActive: false } });
    await service.apply(se, { startDate: day, endDate: day, reason: 'Unwell' } as any);
    const approver = await service.resolveApprover('se');
    assert.equal(approver?.id, 'rsh');
    assert.equal(approver?.isDirectManager, false);
    assert.equal(state.notifications[0].userId, 'rsh');
    assert.match(state.notifications[0].message, /next senior/);
  });

  it('only the routed approver (or an org-wide actor) decides; never the applicant', async () => {
    const { service, state } = makeLeave({ srm: { isActive: false } }, [pending('se')]);
    await assert.rejects(service.approve(rsh, 'l-se', {}), ForbiddenException); // above the approver, not the approver
    await assert.rejects(service.approve(se, 'l-se', {}), ForbiddenException);
    await assert.rejects(service.approve(rsh2, 'l-se', {}), ForbiddenException);
    const approved = await service.approve(ssh, 'l-se', { comment: 'ok' });
    assert.equal(approved.status, LeaveStatus.APPROVED);
    assert.equal(state.updates[0].reviewedById, 'ssh');
    assert.ok(state.notifications.some((n) => n.userId === 'se' && n.type === NotificationType.APPROVAL_DECIDED));
  });

  it('lets the MD decide anyone, and self-approve only when nobody sits above', async () => {
    const { service } = makeLeave({}, [pending('other'), pending('md')]);
    assert.equal((await service.reject(md, 'l-other', {})).status, LeaveStatus.REJECTED);
    assert.equal((await service.approve(md, 'l-md', {})).status, LeaveStatus.APPROVED);
  });

  it("shows a senior their whole team's pending leave, flagging what they can decide", async () => {
    const { service } = makeLeave({}, [pending('se'), pending('srm'), pending('other')]);
    const rows = await service.getTeamPending(rsh);
    const flags = Object.fromEntries(rows.map((r: Row) => [r.userId, r.canReview]));
    assert.deepEqual(flags, { se: false, srm: false });
    const sshRows = await service.getTeamPending(ssh);
    assert.deepEqual(Object.fromEntries(sshRows.map((r: Row) => [r.userId, r.canReview])), { se: false, srm: true });
  });
});

describe('deleting people in a 3-level team', () => {
  function makeDeletion() {
    const tree = people();
    const prisma: any = { user: { findUnique: async ({ where }: Row) => tree[where.id] ?? null } };
    return new UserDeletionService(prisma, {} as any, {} as any);
  }

  it('needs users.move and the person strictly below you', async () => {
    const service = makeDeletion();
    assert.equal((await service.getDeletableUser(rsh, 'se')).id, 'se');
    assert.equal((await service.getDeletableUser(ssh, 'se')).id, 'se');
    await assert.rejects(service.getDeletableUser(srm, 'se'), ForbiddenException); // SRM has no users.move
    await assert.rejects(service.getDeletableUser(rsh, 'other'), NotFoundException);
    await assert.rejects(service.getDeletableUser(rsh, 'rsh'), ForbiddenException);
    assert.equal((await service.getDeletableUser(md, 'other')).id, 'other');
  });
});
