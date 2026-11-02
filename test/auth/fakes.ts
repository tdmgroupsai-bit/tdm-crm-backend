import { randomUUID } from 'crypto';
import { OrganizationStatus, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { PersonalAccessTokenService } from '../../src/common/auth/personal-access-token.service';

type Row = Record<string, any>;

export const ORG = { id: 'org-1', status: OrganizationStatus.ACTIVE as OrganizationStatus };
export const AGENT_ROW = {
  id: 'agent-1',
  organizationId: ORG.id,
  email: 'amit@example.test',
  role: UserRole.AGENT as UserRole,
  isActive: true,
  isDeleted: false,
  isVerified: true,
};
export const AGENT: AuthenticatedUser = { userId: AGENT_ROW.id, email: AGENT_ROW.email, role: UserRole.AGENT, organizationId: ORG.id };

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    const value = row[key];
    if (wanted && typeof wanted === 'object' && !(wanted instanceof Date)) {
      if ('in' in wanted) return wanted.in.includes(value);
      if ('gt' in wanted) return value > wanted.gt;
    }
    return value === wanted;
  });
}

/** Just enough of PrismaService, in memory, for personal access tokens. */
export function fakePrisma() {
  const tokens: Row[] = [];
  const user = { ...AGENT_ROW };
  const org = { ...ORG };
  const personalAccessToken = {
    async findMany({ where, select }: Row) {
      // Least recently used first (never-used first), like the service asks for.
      return tokens
        .filter((t) => matches(t, where))
        .sort((a, b) => (a.lastUsedAt?.getTime() ?? 0) - (b.lastUsedAt?.getTime() ?? 0) || a.createdAt - b.createdAt)
        .map((t) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, t[k]])) : { ...t }));
    },
    async updateMany({ where, data }: Row) {
      const hit = tokens.filter((t) => matches(t, where));
      hit.forEach((t) => Object.assign(t, data));
      return { count: hit.length };
    },
    async create({ data }: Row) {
      const row = { id: randomUUID(), createdAt: new Date(Date.now() + tokens.length), lastUsedAt: null, revokedAt: null, ...data };
      tokens.push(row);
      return { ...row };
    },
    async findUnique({ where }: Row) {
      const row = tokens.find((t) => t.tokenHash === where.tokenHash);
      return row ? { ...row, user: { ...user, organization: { status: org.status } } } : null;
    },
    async update({ where, data }: Row) {
      const row = tokens.find((t) => t.id === where.id)!;
      Object.assign(row, data);
      return { ...row };
    },
  };
  const prisma = {
    personalAccessToken,
    async $transaction(ops: Promise<unknown>[]) {
      return Promise.all(ops);
    },
  };
  return { prisma, tokens, user, org };
}

export function setup() {
  const fake = fakePrisma();
  const service = new PersonalAccessTokenService(fake.prisma as any);
  return { ...fake, service };
}
