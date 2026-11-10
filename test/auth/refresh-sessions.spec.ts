import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { UnauthorizedException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { AuthService } from '../../src/modules/user-integration/SuperAdmin/services/auth.service';

type Row = Record<string, any>;
const DAY_MS = 86_400_000;
const config = (values: Record<string, unknown> = {}) => ({ get: (key: string, fallback?: unknown) => values[key] ?? fallback }) as any;

/** AuthService over an in-memory refresh_tokens table, signed in once. */
async function signedIn(values: Record<string, unknown> = {}) {
  const tokens: Row[] = [];
  const user = { id: 'u1', email: 'neha@x.test', role: UserRole.AGENT, organizationId: 'org-1', isActive: true };
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, wanted]) => row[key] === wanted);
  const prisma = {
    user: { findUnique: async () => user },
    refreshToken: {
      async create({ data }: Row) {
        const row = { id: randomUUID(), revoked: false, createdAt: new Date(), ...data };
        tokens.push(row);
        return { ...row };
      },
      async findFirst({ where }: Row) {
        const row = tokens.find((t) => matches(t, where));
        return row ? { ...row } : null;
      },
      async updateMany({ where, data }: Row) {
        const hit = tokens.filter((t) => matches(t, where));
        hit.forEach((t) => Object.assign(t, data));
        return { count: hit.length };
      },
    },
  };
  const service = new AuthService(prisma as any, { sign: () => 'jwt' } as any, config(values), {} as any, {} as any, {} as any, {} as any);
  const loginToken: string = await (service as any).issueRefreshToken(user.id);
  const refresh = async (refreshToken: string) => (await service.refresh({ refreshToken })).refreshToken;
  const refused = (refreshToken: string) => assert.rejects(service.refresh({ refreshToken }), UnauthorizedException);
  return { service, tokens, user, loginToken, refresh, refused };
}

describe('Refresh tokens: only Logout ends a session', () => {
  it('a refresh reply that never arrives does not log the user out', async () => {
    const { loginToken, refresh } = await signedIn();
    await refresh(loginToken); // laptop slept / Wi-Fi dropped: the browser never got this one
    const next = await refresh(loginToken); // so it tries again with the token it still has
    assert.ok(await refresh(next));
  });

  it('several lost replies in a row still do not log the user out', async () => {
    const { loginToken, refresh } = await signedIn();
    for (let i = 0; i < 5; i++) await refresh(loginToken);
    assert.ok(await refresh(await refresh(loginToken)));
  });

  it('stays signed in across a long run of hourly refreshes', async () => {
    const { loginToken, refresh } = await signedIn();
    let token = loginToken;
    for (let i = 0; i < 24 * 30; i++) token = await refresh(token);
    assert.ok(await refresh(token));
  });

  it('two tabs refreshing with the same token at once both stay signed in', async () => {
    const { loginToken, refresh } = await signedIn();
    const [tabA, tabB] = await Promise.all([refresh(loginToken), refresh(loginToken)]);
    assert.ok(await refresh(tabA));
    assert.ok(await refresh(tabB));
  });

  it('a replaced token stops working once its replacement has been used', async () => {
    const { loginToken, refresh, refused } = await signedIn();
    const next = await refresh(loginToken);
    await refresh(next);
    await refused(loginToken);
  });

  it('a token whose "replaced" part was edited is refused', async () => {
    const { loginToken, refresh, refused } = await signedIn();
    const next = await refresh(loginToken);
    await refused(`${next.slice(0, next.lastIndexOf('.'))}.${randomUUID()}`);
  });

  it('tokens issued before this change (two parts) still refresh', async () => {
    const { loginToken, refresh } = await signedIn();
    assert.equal(loginToken.split('.').length, 2);
    assert.equal((await refresh(loginToken)).split('.').length, 3);
  });

  it('each token lasts 365 days by default, counted from its own refresh', async () => {
    const { loginToken, refresh, tokens } = await signedIn();
    await refresh(loginToken);
    for (const row of tokens) {
      assert.ok(Math.abs(row.expiresAt.getTime() - (Date.now() + 365 * DAY_MS)) < 60_000);
    }
  });

  it('honours JWT_REFRESH_EXPIRES_IN, and falls back to 365 days for a value it cannot read', async () => {
    const custom = await signedIn({ JWT_REFRESH_EXPIRES_IN: '30d' });
    assert.ok(Math.abs(custom.tokens[0].expiresAt.getTime() - (Date.now() + 30 * DAY_MS)) < 60_000);
    const unreadable = await signedIn({ JWT_REFRESH_EXPIRES_IN: 'forever' });
    assert.ok(Math.abs(unreadable.tokens[0].expiresAt.getTime() - (Date.now() + 365 * DAY_MS)) < 60_000);
  });

  it('Logout ends the session, including the token it replaced', async () => {
    const { service, loginToken, refresh, refused } = await signedIn();
    const next = await refresh(loginToken); // loginToken still works: next hasn't been used yet
    assert.deepEqual(await service.logout({ refreshToken: next }), { success: true });
    await refused(next);
    await refused(loginToken);
  });

  it('Logout right after signing in ends the session', async () => {
    const { service, loginToken, refused } = await signedIn();
    assert.deepEqual(await service.logout({ refreshToken: loginToken }), { success: true });
    await refused(loginToken);
  });

  it('a made-up token cannot log anyone else out', async () => {
    const { service, loginToken, refresh, tokens } = await signedIn();
    await refresh(loginToken);
    const forged = `${Buffer.from('u1').toString('base64url')}.nope.${tokens[0].id}`;
    assert.deepEqual(await service.logout({ refreshToken: forged }), { success: false });
    assert.ok(await refresh(loginToken));
  });

  it('a deactivated user is signed out', async () => {
    const { loginToken, user, refused } = await signedIn();
    user.isActive = false;
    await refused(loginToken);
  });
});
