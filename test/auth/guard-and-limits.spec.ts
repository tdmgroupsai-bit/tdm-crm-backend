import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as bcrypt from 'bcrypt';
import { ConflictException, ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../src/common/guards/jwt-auth.guard';
import { LoginRateLimiter } from '../../src/common/auth/login-rate-limiter.service';
import { currentRequestContext, requestContextMiddleware } from '../../src/common/auth/request-context';
import { SESSION_ONLY_KEY } from '../../src/common/auth/session-only.decorator';
import { REQUIRED_PERMISSIONS_KEY } from '../../src/common/access/require-permission.decorator';
import { redactSecrets } from '../../src/common/auth/token-redaction.interceptor';
import { EncryptionService } from '../../src/common/crypto/encryption.service';
import { AuthService } from '../../src/modules/user-integration/SuperAdmin/services/auth.service';
import { AGENT, setup } from './fakes';

// Stands in for AccessService: every user loads as an active SE (no permissions).
const fakeAccess = (overrides: Record<string, unknown> = {}) =>
  ({
    load: async () => ({
      role: UserRole.AGENT,
      organizationId: 'org-1',
      isActive: true,
      isDeleted: false,
      profile: {
        designationId: 'd-se', designationCode: 'SE', designationName: 'Sales Executive', level: 8,
        permissions: [], isSystemAdmin: false, orgWide: false, managerId: null, regionId: null, segmentId: null,
        teamUserIds: [AGENT.userId],
      },
      ...overrides,
    }),
  }) as any;

const config = (values: Record<string, unknown> = {}) => ({ get: (key: string, fallback?: unknown) => values[key] ?? fallback }) as any;

function context(authorization: string | undefined, sessionOnly = false) {
  const request: any = { headers: authorization ? { authorization } : {} };
  const handler = () => undefined;
  if (sessionOnly) Reflect.defineMetadata(SESSION_ONLY_KEY, true, handler);
  class Controller {}
  return {
    request,
    ctx: { switchToHttp: () => ({ getRequest: () => request }), getHandler: () => handler, getClass: () => Controller } as any,
  };
}

describe('JwtAuthGuard with personal access tokens', () => {
  it('signs the request in as the token’s user and notes "via" for the request', async () => {
    const { service } = setup();
    const { token, id } = await service.create(AGENT, 'Claude');
    const guard = new JwtAuthGuard(service, new Reflector(), fakeAccess());
    const { request, ctx } = context(`Bearer ${token}`);

    await new Promise<void>((resolve, reject) =>
      requestContextMiddleware(null, null, () => {
        guard.canActivate(ctx).then((ok) => {
          assert.equal(ok, true);
          assert.deepEqual(currentRequestContext(), { via: 'Claude', viaTokenId: id });
          resolve();
        }, reject);
      }),
    );
    assert.equal(request.user.userId, AGENT.userId);
    assert.equal(request.user.tokenId, id);
  });

  it('refuses a bad token and @SessionOnly routes', async () => {
    const { service } = setup();
    const { token } = await service.create(AGENT, 'Claude');
    const guard = new JwtAuthGuard(service, new Reflector(), fakeAccess());

    await assert.rejects(guard.canActivate(context('Bearer tdm_pat_nope').ctx), UnauthorizedException);
    await assert.rejects(guard.canActivate(context(`Bearer ${token}`, true).ctx), ForbiddenException);
  });

  it('attaches the access profile, and refuses deactivated accounts and missing permissions', async () => {
    const { service } = setup();
    const { token } = await service.create(AGENT, 'Claude');

    const ok = context(`Bearer ${token}`);
    await new JwtAuthGuard(service, new Reflector(), fakeAccess()).canActivate(ok.ctx);
    assert.equal(ok.request.user.access.designationCode, 'SE');

    const inactive = new JwtAuthGuard(service, new Reflector(), fakeAccess({ isActive: false }));
    await assert.rejects(inactive.canActivate(context(`Bearer ${token}`).ctx), UnauthorizedException);

    const needsExport = context(`Bearer ${token}`);
    Reflect.defineMetadata(REQUIRED_PERMISSIONS_KEY, ['leads.export'], needsExport.ctx.getHandler());
    await assert.rejects(new JwtAuthGuard(service, new Reflector(), fakeAccess()).canActivate(needsExport.ctx), ForbiddenException);
  });
});

describe('LoginRateLimiter', () => {
  it('pauses a key after its maximum and frees it after clear()', () => {
    const limiter = new LoginRateLimiter(config({ LOGIN_MAX_FAILURES_PER_ACCOUNT: 2 }));
    const rule = limiter.loginFailuresPerAccount;
    limiter.record([rule, 'a@x.test']);
    limiter.assertAllowed([rule, 'a@x.test']);
    limiter.record([rule, 'a@x.test']);
    assert.throws(() => limiter.assertAllowed([rule, 'a@x.test']), (err: HttpException) => err.getStatus() === 429);
    limiter.assertAllowed([rule, 'b@x.test'], [rule, undefined]);
    limiter.clear(rule, 'a@x.test');
    limiter.assertAllowed([rule, 'a@x.test']);
  });

  it('forgets counts once the window has passed', () => {
    const limiter = new LoginRateLimiter(config({ LOGIN_MAX_FAILURES_PER_IP: 1, AUTH_RATE_WINDOW_MINUTES: 0 }));
    limiter.record([limiter.loginFailuresPerIp, '1.2.3.4']);
    limiter.assertAllowed([limiter.loginFailuresPerIp, '1.2.3.4']);
  });
});

describe('AuthService.login rate limits', () => {
  async function authService() {
    const user = { id: 'u1', email: 'neha@x.test', role: UserRole.MANAGER, organizationId: 'org-1', isActive: true, isVerified: true, firstName: 'Neha', lastName: 'K', passwordHash: await bcrypt.hash('right-password', 4) };
    const prisma = {
      user: { findFirst: async ({ where }: any) => (where.email === user.email ? user : null) },
      refreshToken: { create: async () => ({}) },
    };
    const limiter = new LoginRateLimiter(config({ LOGIN_MAX_FAILURES_PER_ACCOUNT: 3, LOGIN_MAX_FAILURES_PER_IP: 5 }));
    const service = new AuthService(prisma as any, { sign: () => 'jwt' } as any, config(), {} as any, {} as any, limiter, {} as any);
    return service;
  }

  it('pauses an account after repeated wrong passwords, even for the right one', async () => {
    const service = await authService();
    for (let i = 0; i < 3; i++) await assert.rejects(service.login({ email: 'Neha@x.test', password: 'wrong' }, '10.0.0.1'), UnauthorizedException);
    await assert.rejects(service.login({ email: 'neha@x.test', password: 'right-password' }, '10.0.0.2'), (err: HttpException) => err.getStatus() === 429);
  });

  it('pauses an IP that tries many accounts; a success resets the account count', async () => {
    const service = await authService();
    await assert.rejects(service.login({ email: 'neha@x.test', password: 'wrong' }, '10.0.0.9'), UnauthorizedException);
    assert.equal((await service.login({ email: 'neha@x.test', password: 'right-password' }, '10.0.0.9')).accessToken, 'jwt');
    for (let i = 0; i < 4; i++) await assert.rejects(service.login({ email: `nobody${i}@x.test`, password: 'x' }, '10.0.0.9'), UnauthorizedException);
    await assert.rejects(service.login({ email: 'neha@x.test', password: 'right-password' }, '10.0.0.9'), (err: HttpException) => err.getStatus() === 429);
    assert.equal((await service.login({ email: 'neha@x.test', password: 'right-password' }, '10.0.0.10')).accessToken, 'jwt');
  });
});

describe('redactSecrets', () => {
  it('drops secret fields at any depth and leaves class instances alone', () => {
    class Decimal {
      constructor(readonly value: string) {}
      toJSON() {
        return this.value;
      }
    }
    const out: any = redactSecrets({
      id: 'i1',
      webhookUrl: 'https://x/webhooks/leads/secret',
      nested: [{ verifyToken: 'v', name: 'ok' }],
      bookingValue: new Decimal('4500000'),
      when: new Date(0),
    });
    assert.deepEqual(JSON.parse(JSON.stringify(out)), { id: 'i1', nested: [{ name: 'ok' }], bookingValue: '4500000', when: new Date(0).toISOString() });
    assert.ok(out.bookingValue instanceof Decimal);
  });
});

describe('EncryptionService.decrypt', () => {
  it('reports credentials saved under another key as a 409, not a crash', () => {
    const a = new EncryptionService(config({ CREDENTIALS_ENCRYPTION_KEY: 'a'.repeat(64) }));
    const b = new EncryptionService(config({ CREDENTIALS_ENCRYPTION_KEY: 'b'.repeat(64) }));
    assert.equal(a.decrypt(a.encrypt('secret')), 'secret');
    assert.throws(() => b.decrypt(a.encrypt('secret')), ConflictException);
    assert.throws(() => a.decrypt('not-encrypted'), ConflictException);
  });
});
