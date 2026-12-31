import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { LeadStatus, UserRole } from '@prisma/client';
import type { AccessProfile, AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { DEFAULT_DESIGNATIONS } from '../../src/common/access/designations';
import { LeadsService } from '../../src/modules/lead-ingestion/services/leads.service';
import { LeadNotificationsService } from '../../src/modules/lead-ingestion/services/lead-notifications.service';
import { LeadAllocationService } from '../../src/modules/lead-ingestion/services/lead-allocation.service';

type Row = Record<string, any>;

// md (MD)
// ├── rsh-n (RSH, north) ── ssh-n (SSH) ── srm-n (SRM) ── se-n (SE)
// └── rsh-s (RSH, south) ── se-s (SE)
// plus a legacy Presales account with no designation, reporting to nobody.
const PEOPLE: Row[] = [
  { id: 'md', code: 'MD', managerId: null, role: UserRole.ADMIN },
  { id: 'rsh-n', code: 'RSH', managerId: 'md', regionId: 'north' },
  { id: 'ssh-n', code: 'SSH', managerId: 'rsh-n', regionId: 'north', segmentId: 'north-1' },
  { id: 'srm-n', code: 'SRM', managerId: 'ssh-n', regionId: 'north', segmentId: 'north-1' },
  { id: 'se-n', code: 'SE', managerId: 'srm-n', regionId: 'north', segmentId: 'north-1', role: UserRole.AGENT },
  { id: 'rsh-s', code: 'RSH', managerId: 'md', regionId: 'south' },
  { id: 'se-s', code: 'SE', managerId: 'rsh-s', regionId: 'south', role: UserRole.AGENT },
  { id: 'legacy', code: null, managerId: null, role: UserRole.PRESALES },
];

const designationOf = (code: string | null) => {
  const d = DEFAULT_DESIGNATIONS.find((x) => x.code === code);
  return d ? { code: d.code, name: d.name, receivesLeads: d.receivesLeads } : null;
};

function users(): Row[] {
  return PEOPLE.map((p) => ({
    id: p.id,
    organizationId: 'org',
    firstName: p.id.toUpperCase(),
    lastName: 'X',
    email: `${p.id}@x.test`,
    role: p.role ?? UserRole.MANAGER,
    managerId: p.managerId,
    regionId: p.regionId ?? null,
    segmentId: p.segmentId ?? null,
    isActive: true,
    isDeleted: false,
    isSystemAdmin: false,
    designationId: p.code ? `d-${p.code}` : null,
    designation: designationOf(p.code),
  }));
}

/** The closure table (depth 0 is the person themself), from managerId. */
function hierarchy(): Row[] {
  const rows: Row[] = [];
  for (const p of PEOPLE) {
    let depth = 0;
    for (let at: Row | undefined = p; at; at = PEOPLE.find((m) => m.id === at!.managerId), depth++) {
      rows.push({ ancestorId: at.id, descendantId: p.id, depth });
    }
  }
  return rows;
}

const subtree = (id: string) => hierarchy().filter((r) => r.ancestorId === id).map((r) => r.descendantId);

function actor(userId: string): AuthenticatedUser {
  const person = PEOPLE.find((p) => p.id === userId)!;
  const d = DEFAULT_DESIGNATIONS.find((x) => x.code === person.code)!;
  const access: AccessProfile = {
    designationId: `d-${d.code}`,
    designationCode: d.code,
    designationName: d.name,
    level: d.level,
    permissions: [...d.permissions],
    isSystemAdmin: false,
    orgWide: d.permissions.includes('scope.org'),
    managerId: person.managerId,
    regionId: person.regionId ?? null,
    segmentId: person.segmentId ?? null,
    teamUserIds: subtree(userId),
  };
  return { userId, email: `${userId}@x.test`, role: person.role ?? UserRole.MANAGER, organizationId: 'org', access };
}

/** Evaluates the Prisma filters the services build against a row (relations as nested rows). */
function matches(row: Row | null | undefined, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return (cond as Row[]).every((w) => matches(row, w));
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    const value = row?.[key] ?? null;
    if (cond === null) return value === null;
    if (typeof cond !== 'object' || cond instanceof Date) return value === cond;
    if ('in' in cond) return cond.in.includes(value);
    if ('notIn' in cond) return !cond.notIn.includes(value);
    if ('not' in cond) return value !== cond.not;
    if ('gt' in cond) return value > cond.gt;
    if ('some' in cond) return (value ?? []).some((v: Row) => matches(v, cond.some));
    return value !== null && matches(value, cond);
  });
}

/** Just enough of PrismaService for the lead flows, people and notifications under test. */
class FakePrisma {
  users = users();
  leads: Row[] = [
    { id: 'lead-n', leadNumber: 1, fullName: 'North Lead', assignedToId: 'se-n', status: LeadStatus.ASSIGNED },
    { id: 'lead-s', leadNumber: 2, fullName: 'South Lead', assignedToId: 'se-s', status: LeadStatus.ASSIGNED },
    { id: 'lead-free', leadNumber: 3, fullName: 'Unassigned Lead', assignedToId: null, status: LeadStatus.NEW },
  ].map((l) => ({ organizationId: 'org', phone: '+919800000000', convertedChainIds: [], convertedAt: null, ...l }));
  collaborators: Row[] = [];
  activityLogs: Row[] = [];
  notifications: Row[] = [];

  private userById = (id: string | null) => this.users.find((u) => u.id === id) ?? null;

  /** A lead with its relations filled in, as an include/select would return them (and then some). */
  private leadView = (l: Row): Row => ({
    ...l,
    assignedTo: this.userById(l.assignedToId),
    collaborators: this.collaboratorRows(l.id),
    handovers: [],
    interestedProjects: [],
    activityLogs: [],
    project: null,
    importBatch: null,
    adSource: null,
    _count: { whatsappMessages: 0 },
  });

  private collaboratorRows = (leadId: string) =>
    this.collaborators
      .filter((c) => c.leadId === leadId)
      .map((c) => ({ ...c, user: this.userById(c.userId), addedBy: this.userById(c.addedById) }));

  lead = {
    findMany: async ({ where }: { where: Row }) => this.leads.map(this.leadView).filter((l) => matches(l, where)),
    findFirst: async ({ where }: { where: Row }) => this.leads.map(this.leadView).find((l) => matches(l, where)) ?? null,
    findUnique: async ({ where }: { where: Row }) => {
      const l = this.leads.find((x) => x.id === where.id);
      return l ? this.leadView(l) : null;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const l = this.leads.find((x) => x.id === where.id)!;
      Object.assign(l, data);
      return this.leadView(l);
    },
  };
  user = {
    findFirst: async ({ where }: { where: Row }) => this.users.find((u) => matches(u, where)) ?? null,
    findUnique: async ({ where }: { where: Row }) => this.userById(where.id),
    findMany: async ({ where }: { where: Row }) =>
      this.users.filter((u) => matches(u, where)).sort((a, b) => a.id.localeCompare(b.id)),
  };
  userHierarchy = {
    findMany: async ({ where, orderBy }: { where: Row; orderBy?: Row }) => {
      const rows = hierarchy().filter((r) => matches(r, where));
      return orderBy ? rows.sort((a, b) => a.depth - b.depth) : rows;
    },
  };
  leadCollaborator = {
    create: async ({ data }: { data: Row }) => {
      if (this.collaborators.some((c) => c.leadId === data.leadId && c.userId === data.userId)) throw new Error('P2002');
      const row = { createdAt: new Date(), ...data };
      this.collaborators.push(row);
      return row;
    },
    findMany: async ({ where }: { where: Row }) => this.collaboratorRows(where.leadId),
    deleteMany: async ({ where }: { where: Row }) => {
      const before = this.collaborators.length;
      this.collaborators = this.collaborators.filter((c) => !matches(c, where));
      return { count: before - this.collaborators.length };
    },
  };
  leadActivityLog = {
    create: async ({ data }: { data: Row }) => {
      this.activityLogs.push(data);
      return data;
    },
  };
  leadHandover = { createMany: async () => ({ count: 0 }), updateMany: async () => ({ count: 0 }) };
  notification = {
    create: async ({ data }: { data: Row }) => {
      this.notifications.push(data);
      return data;
    },
    createMany: async ({ data }: { data: Row[] }) => {
      this.notifications.push(...data);
      return { count: data.length };
    },
  };
}

function setup() {
  const prisma = new FakePrisma();
  const notified: Row[] = [];
  const notifications = {
    notifyAssigned: async () => undefined,
    notifyCollaboratorAdded: async (lead: Row, collaboratorId: string, by: Row, note: string | null) => {
      notified.push({ leadId: lead.id, collaboratorId, by: by.name, note });
    },
  };
  const autoTasks = { moveToAssignee: async () => undefined, cancelAll: async () => undefined, sync: async () => undefined };
  const leads = new LeadsService(prisma as never, {} as never, {} as never, notifications as never, {} as never, autoTasks as never);
  const visibleIds = async (userId: string) => (await leads.findAll(actor(userId))).map((l) => l.id).sort();
  return { prisma, leads, notified, visibleIds };
}

describe('team scope across levels', () => {
  it('lets every senior in the chain see a lead held three levels down, and nobody in another team', async () => {
    const { visibleIds } = setup();
    for (const senior of ['rsh-n', 'ssh-n', 'srm-n']) {
      assert.deepEqual(await visibleIds(senior), ['lead-n'], senior);
    }
    assert.deepEqual(await visibleIds('se-n'), ['lead-n']);
    assert.deepEqual(await visibleIds('rsh-s'), ['lead-s']);
    assert.deepEqual(await visibleIds('md'), ['lead-free', 'lead-n', 'lead-s']);
  });

  it('hides another team’s lead (and an unassigned one) when opened by id', async () => {
    const { leads } = setup();
    await assert.rejects(leads.findOne(actor('rsh-n'), 'lead-s'), NotFoundException);
    await assert.rejects(leads.findOne(actor('ssh-n'), 'lead-free'), NotFoundException);
    assert.equal((await leads.findOne(actor('rsh-n'), 'lead-n')).viewOnly, false);
  });
});

describe('assigning within the team', () => {
  it('moves a lead to someone in the actor’s team', async () => {
    const { prisma, leads } = setup();
    await leads.assign(actor('rsh-n'), 'lead-n', 'srm-n');
    assert.equal(prisma.leads.find((l) => l.id === 'lead-n')!.assignedToId, 'srm-n');
  });

  it('refuses a target outside the team, a lead held outside it, an unassigned lead, and designations without leads.reassign', async () => {
    const { leads } = setup();
    await assert.rejects(leads.assign(actor('rsh-n'), 'lead-n', 'se-s'), ForbiddenException);
    await assert.rejects(leads.assign(actor('rsh-n'), 'lead-s', 'srm-n'), NotFoundException);
    await assert.rejects(leads.assign(actor('ssh-n'), 'lead-free', 'srm-n'), NotFoundException);
    await assert.rejects(leads.assign(actor('srm-n'), 'lead-n', 'srm-n'), ForbiddenException);
  });

  it('lets the MD hand any lead, an unassigned one included, to anyone', async () => {
    const { prisma, leads } = setup();
    await leads.assign(actor('md'), 'lead-free', 'se-s');
    assert.equal(prisma.leads.find((l) => l.id === 'lead-free')!.assignedToId, 'se-s');
  });
});

describe('collaborators', () => {
  it('gives a collaborator from another team full access, and takes it away again', async () => {
    const { leads, visibleIds, notified } = setup();
    const outsider = actor('se-s');
    await assert.rejects(leads.findOne(outsider, 'lead-n'), NotFoundException);
    await assert.rejects(leads.updateStatus(outsider, 'lead-n', { status: LeadStatus.LOST } as never), ForbiddenException);

    const list = await leads.addCollaborator(actor('srm-n'), 'lead-n', 'se-s', '  handles the site visit ');
    assert.deepEqual(
      list.map(({ createdAt, ...c }) => ({ ...c, hasDate: createdAt instanceof Date })),
      [
        {
          userId: 'se-s',
          name: 'SE-S X',
          designationName: 'Sales Executive',
          note: 'handles the site visit',
          addedBy: { id: 'srm-n', name: 'SRM-N X' },
          hasDate: true,
        },
      ],
    );
    assert.deepEqual(notified, [{ leadId: 'lead-n', collaboratorId: 'se-s', by: 'SRM-N X', note: 'handles the site visit' }]);

    assert.deepEqual(await visibleIds('se-s'), ['lead-n', 'lead-s']);
    const detail = await leads.findOne(outsider, 'lead-n');
    assert.equal(detail.viewOnly, false);
    assert.equal(detail.collaborators[0].userId, 'se-s');
    await leads.updateStatus(outsider, 'lead-n', { status: LeadStatus.IN_PROGRESS, progressStage: 'CONTACTED' } as never);

    assert.deepEqual(await leads.removeCollaborator(actor('srm-n'), 'lead-n', 'se-s'), []);
    await assert.rejects(leads.findOne(outsider, 'lead-n'), NotFoundException);
  });

  it('refuses the assignee, a repeat, an unknown person, and someone who can only view the lead', async () => {
    const { leads } = setup();
    await assert.rejects(leads.addCollaborator(actor('srm-n'), 'lead-n', 'se-n'), BadRequestException);
    await leads.addCollaborator(actor('srm-n'), 'lead-n', 'rsh-s');
    await assert.rejects(leads.addCollaborator(actor('srm-n'), 'lead-n', 'rsh-s'), ConflictException);
    await assert.rejects(leads.addCollaborator(actor('srm-n'), 'lead-n', 'nobody'), BadRequestException);
    await assert.rejects(leads.addCollaborator(actor('se-s'), 'lead-n', 'legacy'), NotFoundException);
    await assert.rejects(leads.removeCollaborator(actor('srm-n'), 'lead-n', 'se-s'), NotFoundException);
  });

  it('drops the collaborator entry when the lead is assigned to that person', async () => {
    const { prisma, leads } = setup();
    await leads.addCollaborator(actor('srm-n'), 'lead-n', 'ssh-n');
    await leads.assign(actor('rsh-n'), 'lead-n', 'ssh-n');
    assert.equal(prisma.collaborators.length, 0);
  });
});

describe('credit for a conversion', () => {
  it('is fixed to the assignee, their region, segment and chain of seniors, and cleared when the lead leaves Converted', async () => {
    const { prisma, leads } = setup();
    await leads.updateStatus(actor('srm-n'), 'lead-n', { status: LeadStatus.CONVERTED } as never);
    const lead = prisma.leads.find((l) => l.id === 'lead-n')!;
    assert.ok(lead.convertedAt instanceof Date);
    assert.equal(lead.convertedById, 'se-n');
    assert.equal(lead.convertedRegionId, 'north');
    assert.equal(lead.convertedSegmentId, 'north-1');
    assert.deepEqual(lead.convertedChainIds, ['se-n', 'srm-n', 'ssh-n', 'rsh-n', 'md']);

    // Reassigning a converted lead doesn't move the credit.
    await leads.assign(actor('rsh-n'), 'lead-n', 'srm-n');
    assert.equal(lead.convertedById, 'se-n');

    await leads.updateStatus(actor('srm-n'), 'lead-n', { status: LeadStatus.IN_PROGRESS, progressStage: 'CONTACTED' } as never);
    assert.deepEqual(
      [lead.convertedAt, lead.convertedById, lead.convertedRegionId, lead.convertedSegmentId, lead.convertedChainIds],
      [null, null, null, null, []],
    );
  });
});

describe('the lead detail page', () => {
  it("shows the assignee's designation and whether the caller can ask to take the lead over", async () => {
    const { leads } = setup();
    const bySrm = await leads.findOne(actor('srm-n'), 'lead-n');
    const { code, name } = bySrm.assignedTo!.designation!;
    assert.deepEqual({ code, name }, { code: 'SE', name: 'Sales Executive' });
    assert.deepEqual(bySrm.collaborators, []);
    assert.equal(bySrm.canRequestTakeover, true);
    // An RSH has no takeover permission; nobody can take over their own lead.
    assert.equal((await leads.findOne(actor('rsh-n'), 'lead-n')).canRequestTakeover, false);
    assert.equal((await leads.findOne(actor('se-n'), 'lead-n')).canRequestTakeover, false);
  });

  it('offers no takeover of a closed lead', async () => {
    const { prisma, leads } = setup();
    prisma.leads.find((l) => l.id === 'lead-n')!.status = LeadStatus.CONVERTED;
    assert.equal((await leads.findOne(actor('srm-n'), 'lead-n')).canRequestTakeover, false);
  });
});

describe('who hears about a new lead', () => {
  it("tells the assignee's chain of seniors and the org-wide people — not other teams", async () => {
    const prisma = new FakePrisma();
    const service = new LeadNotificationsService(prisma as never);
    await service.notifyCaptured(prisma.leads.find((l) => l.id === 'lead-n') as never, 'manual entry', null, 'Fix the project team');

    const sent = prisma.notifications.map((n) => n.userId).sort();
    assert.deepEqual(sent, ['md', 'rsh-n', 'srm-n', 'ssh-n']);
    // Only the org-wide people are asked to act.
    assert.deepEqual(
      prisma.notifications.filter((n) => n.title.startsWith('Action needed')).map((n) => n.userId),
      ['md'],
    );
  });

  it('tells only the org-wide people about an unassigned lead', async () => {
    const prisma = new FakePrisma();
    await new LeadNotificationsService(prisma as never).notifyCaptured(prisma.leads.find((l) => l.id === 'lead-free') as never, 'manual entry');
    assert.deepEqual(prisma.notifications.map((n) => n.userId), ['md']);
  });
});

/** Just enough of PrismaService for the round robin and the lost-lead reshuffle. */
class FakeAllocationPrisma extends FakePrisma {
  absent: string[] = [];
  openLeads: Record<string, number> = {};
  cursor: Row | null = null;

  organization = {
    findUnique: async () => ({ leadAllocationMode: 'ORG_WIDE', autoAllocationEnabled: true, projectWisePlatformLeads: false }),
  };
  attendance = {
    findMany: async ({ where }: { where: Row }) => this.absent.filter((id) => where.userId.in.includes(id)).map((userId) => ({ userId })),
  };
  leaveRequest = { findMany: async () => [] };
  leadAllocationState = {
    findFirst: async () => this.cursor,
    create: async ({ data }: { data: Row }) => (this.cursor = { id: 'cursor', ...data }),
    findUniqueOrThrow: async () => this.cursor,
    update: async ({ data }: { data: Row }) => Object.assign(this.cursor!, data),
  };
  $queryRaw = async () => [];
  $transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(this);

  constructor() {
    super();
    (this.lead as Row).groupBy = async ({ where }: { where: Row }) =>
      Object.entries(this.openLeads)
        .filter(([id]) => where.assignedToId.in.includes(id))
        .map(([assignedToId, count]) => ({ assignedToId, _count: { _all: count } }));
  }
}

describe('the round robin', () => {
  it('rotates every channel through the people whose designation receives leads, plus legacy presales', async () => {
    const prisma = new FakeAllocationPrisma();
    const service = new LeadAllocationService(prisma as never);
    const picks: (string | null)[] = [];
    for (const channel of ['PLATFORM', 'WHATSAPP', 'MANUAL', 'PLATFORM', 'MANUAL'] as const) {
      picks.push((await service.allocate('org', null, channel as never)).assigneeId);
    }
    // MD, RSH and SSH don't receive leads.
    assert.deepEqual(picks, ['legacy', 'se-n', 'se-s', 'srm-n', 'legacy']);
  });

  it("hands a lost lead to someone else in the previous holder's team, falling back to the whole pool", async () => {
    const prisma = new FakeAllocationPrisma();
    const service = new LeadAllocationService(prisma as never);
    // se-n's team is everyone under srm-n: only srm-n besides them.
    assert.equal(await service.selectReassignee('org', 'se-n', null), 'srm-n');

    prisma.absent = ['srm-n'];
    prisma.openLeads = { legacy: 4, 'se-s': 1 };
    assert.equal(await service.selectReassignee('org', 'se-n', null), 'se-s');

    // A shuffle limited to a team never leaves it.
    assert.equal(await service.selectReassignee('org', 'se-n', null, subtree('srm-n')), null);
  });
});
