import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrganizationStatus, UserRole } from '@prisma/client';
import { AGENT, setup } from './fakes';

describe('PersonalAccessTokenService.create', () => {
  it('returns the token once and stores only its hash', async () => {
    const { service, tokens } = setup();

    const created = await service.create(AGENT, '  Claude  ', 30);

    assert.match(created.token, /^tdm_pat_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.name, 'Claude');
    assert.equal(tokens.length, 1);
    assert.notEqual(tokens[0].tokenHash, created.token);
    assert.ok(!JSON.stringify(tokens).includes(created.token));
    assert.equal(created.tokenPrefix, created.token.slice(0, 14));
    const days = (created.expiresAt.getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30);
  });

  it('refuses tokens made with a token, but now allows Super Admins', async () => {
    const { service } = setup();
    await assert.rejects(service.create({ ...AGENT, tokenId: 'pat-1' }, 'x'), ForbiddenException);
    // Super Admins may now hold tokens, so the AI connector can act as one
    // (e.g. to create organizations) instead of needing the dashboard.
    const created = await service.create({ ...AGENT, role: UserRole.SUPER_ADMIN }, 'Claude');
    assert.match(created.token, /^tdm_pat_[A-Za-z0-9_-]{43}$/);
  });

  it('keeps at most 20 working tokens, revoking the least recently used', async () => {
    const { service, tokens } = setup();
    for (let i = 0; i < 20; i++) await service.create(AGENT, `app ${i}`);
    tokens.forEach((t, i) => (t.lastUsedAt = i === 0 ? new Date() : new Date(Date.now() - (30 - i) * 60_000)));

    await service.create(AGENT, 'app 20');

    const working = tokens.filter((t) => !t.revokedAt);
    assert.equal(working.length, 20);
    assert.equal(tokens.find((t) => t.revokedAt)?.name, 'app 1');
  });
});

describe('PersonalAccessTokenService.authenticate', () => {
  it('turns a working token into the user, with the token id and name', async () => {
    const { service } = setup();
    const { token, id } = await service.create(AGENT, 'Claude');

    const user = await service.authenticate(token);

    assert.deepEqual(user, { ...AGENT, tokenId: id, via: 'Claude' });
  });

  it('records when it was last used', async () => {
    const { service, tokens } = setup();
    const { token } = await service.create(AGENT, 'Claude');
    await service.authenticate(token);
    await new Promise((r) => setImmediate(r));
    assert.ok(tokens[0].lastUsedAt instanceof Date);
  });

  for (const [why, spoil] of [
    ['revoked', (f: any) => (f.tokens[0].revokedAt = new Date())],
    ['expired', (f: any) => (f.tokens[0].expiresAt = new Date(Date.now() - 1000))],
    ['user deactivated', (f: any) => (f.user.isActive = false)],
    ['user deleted', (f: any) => (f.user.isDeleted = true)],
    ['user unverified', (f: any) => (f.user.isVerified = false)],
    ['organization suspended', (f: any) => (f.org.status = OrganizationStatus.SUSPENDED)],
  ] as const) {
    it(`rejects a token when ${why}`, async () => {
      const fake = setup();
      const { token } = await fake.service.create(AGENT, 'Claude');
      spoil(fake);
      assert.equal(await fake.service.authenticate(token), null);
    });
  }

  it('now accepts a Super Admin user (previously rejected)', async () => {
    const fake = setup();
    fake.user.role = UserRole.SUPER_ADMIN;
    const { token } = await fake.service.create(AGENT, 'Claude');
    assert.ok(await fake.service.authenticate(token));
  });

  it('rejects unknown and malformed tokens', async () => {
    const { service } = setup();
    await service.create(AGENT, 'Claude');
    assert.equal(await service.authenticate('tdm_pat_made-up'), null);
    assert.equal(await service.authenticate('eyJhbGciOi.jwt.token'), null);
    assert.equal(await service.authenticate(`tdm_pat_${'x'.repeat(300)}`), null);
  });
});

describe('PersonalAccessTokenService.revoke and list', () => {
  it('lists working tokens, marking the current one, without hashes', async () => {
    const { service } = setup();
    const a = await service.create(AGENT, 'Claude');
    await service.create(AGENT, 'ChatGPT');

    const listed = await service.list({ ...AGENT, tokenId: a.id });

    assert.equal(listed.length, 2);
    assert.deepEqual(listed.find((t) => t.id === a.id)?.current, true);
    assert.ok(listed.every((t) => !('tokenHash' in t)));
  });

  it('revokes "current" and own tokens only', async () => {
    const { service } = setup();
    const a = await service.create(AGENT, 'Claude');
    const b = await service.create(AGENT, 'ChatGPT');

    await service.revoke({ ...AGENT, tokenId: a.id }, 'current');
    assert.equal(await service.authenticate(a.token), null);

    await assert.rejects(service.revoke({ ...AGENT, userId: 'someone-else' }, b.id), NotFoundException);
    await assert.rejects(service.revoke(AGENT, 'current'), BadRequestException);
    assert.ok(await service.authenticate(b.token));
  });

  it('revokeAllForUser ends every token (password reset)', async () => {
    const { service } = setup();
    const a = await service.create(AGENT, 'Claude');
    const b = await service.create(AGENT, 'ChatGPT');
    await service.revokeAllForUser(AGENT.userId);
    assert.equal(await service.authenticate(a.token), null);
    assert.equal(await service.authenticate(b.token), null);
  });
});
