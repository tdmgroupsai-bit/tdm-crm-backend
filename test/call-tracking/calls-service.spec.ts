import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, utimesSync } from 'fs';
import { join } from 'path';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CallDirection } from '@prisma/client';
import { AGENT, M4A_BYTES, setup, upload } from './fakes';

const call = (phone: string, startedAt: string, durationSeconds = 60, direction: CallDirection = CallDirection.OUTGOING) => ({
  phone,
  startedAt,
  durationSeconds,
  direction,
});

const LEAD = { id: 'lead-1', phoneNormalized: '9876543210', alternatePhonesNormalized: ['9000000001'], assignedToId: 'agent-1' };

describe('CallsService.leadNumbers', () => {
  it('returns primary and alternate numbers once each', async () => {
    const { prisma, service } = setup();
    prisma.visibleLeads = [LEAD, { id: 'lead-2', phoneNormalized: '9000000001', alternatePhonesNormalized: [], assignedToId: 'agent-1' }];

    const { numbers } = await service.leadNumbers(AGENT);

    assert.deepEqual(numbers.sort(), ['9000000001', '9876543210']);
  });
});

describe('CallsService.sync', () => {
  it('stores lead calls, however the number is written, and drops everyone else', async () => {
    const { prisma, service } = setup();
    prisma.visibleLeads = [LEAD];

    const { results } = await service.sync(AGENT, {
      calls: [
        call('+91 98765 43210', '2026-10-06T09:00:00.000Z'),
        call('8888888888', '2026-10-06T09:05:00.000Z'),
        call('09000000001', '2026-10-06T09:10:00.000Z', 0, CallDirection.MISSED),
      ],
    });

    assert.equal(results[1], null);
    assert.equal(prisma.calls.length, 2);
    assert.deepEqual(
      results.map((r) => r?.id),
      [prisma.calls[0].id, undefined, prisma.calls[1].id],
    );
    assert.deepEqual(
      prisma.calls.map((c) => [c.leadId, c.userId, c.organizationId, c.phoneNormalized]),
      [
        ['lead-1', 'agent-1', 'org-1', '9876543210'],
        ['lead-1', 'agent-1', 'org-1', '9000000001'],
      ],
    );
  });

  it('is safe to re-send: the same call is stored once and keeps its id', async () => {
    const { prisma, service } = setup();
    prisma.visibleLeads = [LEAD];
    const batch = { calls: [call('9876543210', '2026-10-06T09:00:00.000Z')] };

    const first = await service.sync(AGENT, batch);
    const second = await service.sync(AGENT, batch);

    assert.equal(prisma.calls.length, 1);
    assert.deepEqual(second.results, first.results);
  });

  it("prefers the caller's own lead when two visible leads share a number", async () => {
    const { prisma, service } = setup();
    prisma.visibleLeads = [{ ...LEAD, id: 'someone-elses', assignedToId: 'agent-2' }, LEAD];

    await service.sync(AGENT, { calls: [call('9876543210', '2026-10-06T09:00:00.000Z')] });

    assert.equal(prisma.calls[0].leadId, 'lead-1');
  });

  it('stores nothing when no number belongs to a lead', async () => {
    const { prisma, service } = setup();

    const { results } = await service.sync(AGENT, { calls: [call('8888888888', '2026-10-06T09:00:00.000Z')] });

    assert.deepEqual(results, [null]);
    assert.equal(prisma.calls.length, 0);
  });
});

describe('CallsService.uploadRecording', () => {
  async function withCall() {
    const ctx = setup();
    ctx.prisma.visibleLeads = [LEAD];
    const { results } = await ctx.service.sync(AGENT, { calls: [call('9876543210', '2026-10-06T09:00:00.000Z')] });
    return { ...ctx, callId: results[0]!.id };
  }

  it('saves the audio and marks the call as recorded', async () => {
    const { prisma, service, dir, callId } = await withCall();

    const view = await service.uploadRecording(AGENT, callId, upload(M4A_BYTES));

    assert.equal(view.hasRecording, true);
    assert.equal(view.connected, true);
    assert.equal('recordingStorageKey' in view, false);
    assert.equal(prisma.calls[0].recordingMimeType, 'audio/mp4');
    assert.deepEqual(readdirSync(dir), [prisma.calls[0].recordingStorageKey]);
  });

  it('keeps the first recording when the upload is repeated', async () => {
    const { prisma, service, dir, callId } = await withCall();
    await service.uploadRecording(AGENT, callId, upload(M4A_BYTES));
    const firstKey = prisma.calls[0].recordingStorageKey;

    await service.uploadRecording(AGENT, callId, upload(M4A_BYTES));

    assert.equal(prisma.calls[0].recordingStorageKey, firstKey);
    assert.deepEqual(readdirSync(dir), [firstKey]);
  });

  it('rejects a file that is not audio', async () => {
    const { service, callId } = await withCall();

    await assert.rejects(service.uploadRecording(AGENT, callId, upload(Buffer.from('<html>not audio</html>'))), BadRequestException);
  });

  it("refuses another user's call", async () => {
    const { service, callId } = await withCall();

    await assert.rejects(service.uploadRecording({ ...AGENT, userId: 'agent-2' }, callId, upload(M4A_BYTES)), NotFoundException);
  });
});

describe('CallsService.purgeOrphanedRecordings', () => {
  it('removes old files no call points at, and nothing else', async () => {
    const { prisma, service, storage, dir } = setup();
    prisma.visibleLeads = [LEAD];
    const { results } = await service.sync(AGENT, { calls: [call('9876543210', '2026-10-06T09:00:00.000Z')] });
    await service.uploadRecording(AGENT, results[0]!.id, upload(M4A_BYTES));
    const inUse = prisma.calls[0].recordingStorageKey;
    const oldOrphan = await storage.save(M4A_BYTES, { mimeType: 'audio/mp4', ext: '.m4a' });
    const freshOrphan = await storage.save(M4A_BYTES, { mimeType: 'audio/mp4', ext: '.m4a' });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const key of [inUse, oldOrphan]) utimesSync(join(dir, key), twoDaysAgo, twoDaysAgo);

    await service.purgeOrphanedRecordings();

    assert.deepEqual(readdirSync(dir).sort(), [inUse, freshOrphan].sort());
  });
});
