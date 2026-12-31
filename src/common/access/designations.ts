import { DesignationTerritory, UserRole } from '@prisma/client';

/**
 * Capabilities a designation can be given. Scope is not part of the key: a
 * holder acts on their own subtree of the reporting tree ("team"), or on the
 * whole organization when they also hold `scope.org` (the MD) or are a
 * system admin. See docs/designations-and-access-plan.md §4.
 */
export const PERMISSIONS = [
  /** Whole-organization scope instead of own subtree (MD). */
  'scope.org',
  /** Reassign leads within scope (single, bulk, lost-lead reshuffle). */
  'leads.reassign',
  /** Ask to take a lead from a junior in your team (RSH approves). */
  'leads.takeover',
  /** Upload Excel/CSV lead sheets. */
  'leads.import',
  /** See and use export/download buttons. Everyone else never sees them. */
  'leads.export',
  /** Delete leads. */
  'leads.delete',
  /** Add people below you in your team and edit their details. */
  'users.manage',
  /** Move people between teams and deactivate them. */
  'users.move',
  /** Decide approval requests routed to you. */
  'approvals.decide',
  /** Create and rename regions. */
  'regions.manage',
  /** Create and rename segments (RSH: in their own region only). */
  'segments.manage',
  /** Set targets for the team. */
  'targets.set',
  /** Team performance / reports. */
  'reports.view',
  /** The Team page (org chart). */
  'team.view',
  /** Create and edit projects. */
  'projects.manage',
  /** Integrations, lead allocation and WhatsApp settings. */
  'settings.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const DesignationCode = {
  MD: 'MD',
  DIRECTOR: 'DIRECTOR',
  RSH: 'RSH',
  SSH: 'SSH',
  SRM: 'SRM',
  RM: 'RM',
  SSE: 'SSE',
  SE: 'SE',
} as const;
export type DesignationCode = (typeof DesignationCode)[keyof typeof DesignationCode];

export interface DesignationDefault {
  code: DesignationCode;
  name: string;
  level: number;
  territory: DesignationTerritory;
  receivesLeads: boolean;
  permissions: Permission[];
}

/**
 * The 8 designations every organization is seeded with, most senior first.
 * The migration 20261231041033_designations_hierarchy_access inserts the same
 * rows for organizations that already existed — keep the two in step.
 */
export const DEFAULT_DESIGNATIONS: DesignationDefault[] = [
  {
    code: 'MD',
    name: 'Managing Director',
    level: 1,
    territory: DesignationTerritory.NONE,
    receivesLeads: false,
    permissions: [...PERMISSIONS],
  },
  {
    code: 'DIRECTOR',
    name: 'Director',
    level: 2,
    territory: DesignationTerritory.NONE,
    receivesLeads: false,
    permissions: [
      'leads.reassign',
      'leads.import',
      'leads.export',
      'users.manage',
      'users.move',
      'approvals.decide',
      'targets.set',
      'reports.view',
      'team.view',
      'projects.manage',
      'settings.manage',
    ],
  },
  {
    code: 'RSH',
    name: 'Regional Sales Head',
    level: 3,
    territory: DesignationTerritory.REGION,
    receivesLeads: false,
    permissions: [
      'leads.reassign',
      'leads.import',
      'leads.export',
      'users.manage',
      'users.move',
      'approvals.decide',
      'segments.manage',
      'targets.set',
      'reports.view',
      'team.view',
    ],
  },
  {
    code: 'SSH',
    name: 'Segment Sales Head',
    level: 4,
    territory: DesignationTerritory.SEGMENT,
    receivesLeads: false,
    permissions: ['leads.reassign', 'leads.import', 'users.manage', 'users.move', 'targets.set', 'reports.view', 'team.view'],
  },
  {
    code: 'SRM',
    name: 'Senior Relationship Manager',
    level: 5,
    territory: DesignationTerritory.NONE,
    receivesLeads: true,
    permissions: ['leads.takeover', 'users.manage', 'reports.view', 'team.view'],
  },
  {
    code: 'RM',
    name: 'Relationship Manager',
    level: 6,
    territory: DesignationTerritory.NONE,
    receivesLeads: true,
    permissions: ['leads.takeover', 'users.manage', 'reports.view', 'team.view'],
  },
  {
    code: 'SSE',
    name: 'Senior Sales Executive',
    level: 7,
    territory: DesignationTerritory.NONE,
    receivesLeads: true,
    permissions: [],
  },
  {
    code: 'SE',
    name: 'Sales Executive',
    level: 8,
    territory: DesignationTerritory.NONE,
    receivesLeads: true,
    permissions: [],
  },
];

/** Designations whose holders may be the subject of a lead takeover. */
export const TAKEOVER_FROM_CODES: string[] = ['SSE', 'SE'];

/**
 * The legacy `User.role` kept in step with a designation, so the mobile app
 * and anything still reading `role` keep working. New code reads the
 * designation and permissions instead.
 */
export function legacyRoleFor(designationCode: string | null | undefined, isSystemAdmin: boolean): UserRole {
  if (isSystemAdmin || designationCode === 'MD') return UserRole.ADMIN;
  if (designationCode === 'SSE' || designationCode === 'SE') return UserRole.AGENT;
  return UserRole.MANAGER;
}
