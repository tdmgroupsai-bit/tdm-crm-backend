import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { UserRole } from '@prisma/client';
import type { AccessProfile, AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { hasPermission, isBelowActor, isInActorTeam, isOrgWide, teamUserIdFilter } from '../../src/common/access/access.util';
import { DEFAULT_DESIGNATIONS, legacyRoleFor, PERMISSIONS } from '../../src/common/access/designations';
import { hasFullLeadAccess, leadVisibilityWhere, teamLeadWhere } from '../../src/common/utils/lead-scope.util';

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
  organizationId: 'org',
  access,
});

// MD → RSH(rsh) → SSH(ssh) → SRM(srm) → SE(se); another region's SE(other).
const md = actor('md', profile('MD', ['md', 'rsh', 'ssh', 'srm', 'se', 'other']), UserRole.ADMIN);
const rsh = actor('rsh', profile('RSH', ['rsh', 'ssh', 'srm', 'se']));
const srm = actor('srm', profile('SRM', ['srm', 'se']));
const se = actor('se', profile('SE', ['se']), UserRole.AGENT);

describe('default designations', () => {
  it('are 8 levels, most senior first, with unique codes', () => {
    assert.deepEqual(
      DEFAULT_DESIGNATIONS.map((d) => d.code),
      ['MD', 'DIRECTOR', 'RSH', 'SSH', 'SRM', 'RM', 'SSE', 'SE'],
    );
    assert.deepEqual(DEFAULT_DESIGNATIONS.map((d) => d.level), [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('only use known permission keys', () => {
    for (const d of DEFAULT_DESIGNATIONS) for (const p of d.permissions) assert.ok(PERMISSIONS.includes(p), `${d.code}: ${p}`);
  });

  it('give export to MD, Director and RSH only', () => {
    const withExport = DEFAULT_DESIGNATIONS.filter((d) => d.permissions.includes('leads.export')).map((d) => d.code);
    assert.deepEqual(withExport, ['MD', 'DIRECTOR', 'RSH']);
  });

  it('let MD…RM add people but not SSE/SE; round robin goes to SRM, RM, SSE, SE', () => {
    const adders = DEFAULT_DESIGNATIONS.filter((d) => d.permissions.includes('users.manage')).map((d) => d.code);
    assert.deepEqual(adders, ['MD', 'DIRECTOR', 'RSH', 'SSH', 'SRM', 'RM']);
    const receivers = DEFAULT_DESIGNATIONS.filter((d) => d.receivesLeads).map((d) => d.code);
    assert.deepEqual(receivers, ['SRM', 'RM', 'SSE', 'SE']);
  });

  it('map to the legacy role kept for older clients', () => {
    assert.equal(legacyRoleFor('MD', false), UserRole.ADMIN);
    assert.equal(legacyRoleFor('SSH', true), UserRole.ADMIN);
    assert.equal(legacyRoleFor('DIRECTOR', false), UserRole.MANAGER);
    assert.equal(legacyRoleFor('RM', false), UserRole.MANAGER);
    assert.equal(legacyRoleFor('SE', false), UserRole.AGENT);
  });
});

describe('team scope', () => {
  it('is the whole subtree, any depth', () => {
    assert.ok(isInActorTeam(rsh, 'se'));
    assert.ok(!isInActorTeam(rsh, 'other'));
    assert.ok(isInActorTeam(md, 'other'));
    assert.ok(isOrgWide(md) && !isOrgWide(rsh));
  });

  it('"below" never includes yourself', () => {
    assert.ok(isBelowActor(srm, 'se'));
    assert.ok(!isBelowActor(srm, 'srm'));
    assert.ok(!isBelowActor(se, 'se'));
  });

  it('filters lead lists by the team, org-wide sees everything', () => {
    assert.deepEqual(teamLeadWhere(md), {});
    assert.deepEqual(teamLeadWhere(rsh), { assignedToId: { in: ['rsh', 'ssh', 'srm', 'se'] } });
    assert.deepEqual(teamUserIdFilter(se), { in: ['se'] });
    assert.equal(teamUserIdFilter(md), undefined);
  });

  it('lets collaborators see and work on a lead outside their team', () => {
    const where = leadVisibilityWhere(se) as { OR: unknown[] };
    assert.equal(where.OR.length, 2);
    const otherTeamLead = { assignedToId: 'other', collaborators: [{ userId: 'se' }] };
    assert.ok(hasFullLeadAccess(se, otherTeamLead));
    assert.ok(!hasFullLeadAccess(se, { assignedToId: 'other', collaborators: [] }));
    assert.ok(hasFullLeadAccess(rsh, { assignedToId: 'se' }));
    assert.ok(!hasFullLeadAccess(rsh, { assignedToId: 'other' }));
  });

  it('a system admin holds every permission (AccessService sets them all)', () => {
    const sys = actor('sys', profile('SSH', ['sys'], { isSystemAdmin: true, orgWide: true, permissions: [...PERMISSIONS] }));
    assert.ok(hasPermission(sys, 'regions.manage'));
    assert.ok(isOrgWide(sys));
    assert.ok(!hasPermission(rsh, 'regions.manage'));
    assert.ok(hasPermission(rsh, 'segments.manage'));
  });

  it('falls back to the legacy role rules for actors without a profile', () => {
    const legacyManager: AuthenticatedUser = { userId: 'm', email: 'm@x.test', role: UserRole.MANAGER, organizationId: 'org' };
    assert.deepEqual(teamLeadWhere(legacyManager), { OR: [{ assignedToId: 'm' }, { assignedTo: { managerId: 'm' } }] });
    assert.ok(hasPermission(legacyManager, 'leads.reassign'));
    assert.ok(!hasPermission(legacyManager, 'leads.export'));
  });
});
