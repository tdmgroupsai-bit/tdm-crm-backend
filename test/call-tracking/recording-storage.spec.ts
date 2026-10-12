import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseByteRange } from '../../src/modules/call-tracking/services/call-recording-storage.service';
import { M4A_BYTES, makeStorage } from './fakes';

describe('parseByteRange', () => {
  it('reads start-end, open-ended and suffix ranges', () => {
    assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseByteRange('bytes=500-', 1000), { start: 500, end: 999 });
    assert.deepEqual(parseByteRange('bytes=-200', 1000), { start: 800, end: 999 });
  });

  it('clamps an end past the file', () => {
    assert.deepEqual(parseByteRange('bytes=900-5000', 1000), { start: 900, end: 999 });
  });

  it('gives null (send the whole file) for anything it cannot honour', () => {
    for (const header of [undefined, '', 'bytes=-', 'bytes=1000-', 'bytes=50-10', 'bytes=0-1,5-9', 'items=0-5']) {
      assert.equal(parseByteRange(header, 1000), null, String(header));
    }
  });
});

describe('CallRecordingStorageService', () => {
  it('recognises audio by its first bytes', () => {
    const { storage } = makeStorage();
    const pad = Buffer.alloc(32);

    assert.equal(storage.detectType(M4A_BYTES)?.ext, '.m4a');
    assert.equal(storage.detectType(Buffer.concat([Buffer.from('#!AMR\n'), pad]))?.ext, '.amr');
    assert.equal(storage.detectType(Buffer.concat([Buffer.from('ID3'), pad]))?.ext, '.mp3');
    assert.equal(storage.detectType(Buffer.concat([Buffer.from([0xff, 0xfb]), pad]))?.ext, '.mp3');
    assert.equal(storage.detectType(Buffer.concat([Buffer.from([0xff, 0xf1]), pad]))?.ext, '.aac');
    assert.equal(storage.detectType(Buffer.concat([Buffer.from('RIFF'), pad.subarray(0, 4), Buffer.from('WAVE'), pad]))?.ext, '.wav');
    assert.equal(storage.detectType(Buffer.from('%PDF-1.7 not audio at all')), null);
    assert.equal(storage.detectType(Buffer.alloc(0)), null);
  });

  it('opens only keys it could have generated', async () => {
    const { storage } = makeStorage();
    const key = await storage.save(M4A_BYTES, { mimeType: 'audio/mp4', ext: '.m4a' });

    const whole = await storage.open(key);
    whole?.stream.destroy();
    const part = await storage.open(key, 'bytes=4-11');
    const chunks: Buffer[] = [];
    for await (const chunk of part!.stream) chunks.push(chunk as Buffer);

    assert.equal(whole?.size, M4A_BYTES.length);
    assert.equal(whole?.range, null);
    assert.equal(Buffer.concat(chunks).toString('latin1'), 'ftypmp42');
    assert.equal(await storage.open('../../.env'), null);
    assert.equal(await storage.open('00000000-0000-0000-0000-000000000000.m4a'), null);
  });
});
