import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { createReadStream, ReadStream } from 'fs';
import { mkdir, readdir, stat, unlink, writeFile } from 'fs/promises';
import { join, resolve } from 'path';

export const MAX_RECORDING_BYTES = 50 * 1024 * 1024;

export interface RecordingType {
  mimeType: string;
  ext: string;
}

export interface ByteRange {
  start: number;
  end: number;
}

const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString('latin1');

// Recognised by the file's first bytes, not its name or the type the phone
// reported: recordings are streamed back with this Content-Type, so the file
// has to really be audio.
const RECORDING_TYPES: (RecordingType & { matches: (b: Buffer) => boolean })[] = [
  // MP4 container — .m4a from the app's own recorder, .3gp/.mp4 from some dialers.
  { mimeType: 'audio/mp4', ext: '.m4a', matches: (b) => ascii(b, 4, 8) === 'ftyp' },
  // Also covers AMR-WB ("#!AMR-WB").
  { mimeType: 'audio/amr', ext: '.amr', matches: (b) => ascii(b, 0, 5) === '#!AMR' },
  { mimeType: 'audio/ogg', ext: '.ogg', matches: (b) => ascii(b, 0, 4) === 'OggS' },
  { mimeType: 'audio/wav', ext: '.wav', matches: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE' },
  { mimeType: 'audio/flac', ext: '.flac', matches: (b) => ascii(b, 0, 4) === 'fLaC' },
  // Raw AAC (ADTS): frame sync with the layer bits at 00.
  { mimeType: 'audio/aac', ext: '.aac', matches: (b) => b[0] === 0xff && (b[1] & 0xf6) === 0xf0 },
  // MP3: an ID3 tag, or a bare MPEG frame (sync with a non-zero layer).
  {
    mimeType: 'audio/mpeg',
    ext: '.mp3',
    matches: (b) => ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0),
  },
];

/**
 * A `Range: bytes=…` header as an inclusive byte range within a file of
 * `size` bytes, or null when there is none or it can't be honoured (the
 * whole file is sent instead). Only single ranges — what audio players ask
 * for when seeking.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  // "bytes=-500" is the last 500 bytes.
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

/**
 * Call recordings uploaded by the mobile app, on the backend's local disk
 * under UPLOADS_DIR/call-recordings — the same volume as brochures and
 * WhatsApp media. Files are named by a random key; the CallLog row holds it.
 */
@Injectable()
export class CallRecordingStorageService {
  private readonly logger = new Logger(CallRecordingStorageService.name);
  private readonly dir: string;

  constructor(config: ConfigService) {
    this.dir = resolve(config.get<string>('UPLOADS_DIR') || join(process.cwd(), 'uploads'), 'call-recordings');
  }

  detectType(buffer: Buffer): RecordingType | null {
    const type = RECORDING_TYPES.find((t) => t.matches(buffer));
    return type ? { mimeType: type.mimeType, ext: type.ext } : null;
  }

  /** Writes the file and returns its storage key. */
  async save(buffer: Buffer, type: RecordingType): Promise<string> {
    const key = `${randomUUID()}${type.ext}`;
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, key), buffer);
    return key;
  }

  /** Best-effort: a file already gone is fine, anything else is logged, not thrown. */
  async delete(key: string): Promise<void> {
    try {
      await unlink(join(this.dir, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`Could not delete call recording ${key}: ${error}`);
      }
    }
  }

  /** The stored file (or the requested part of it), or null when it's missing from disk. */
  async open(key: string, rangeHeader?: string): Promise<{ stream: ReadStream; size: number; range: ByteRange | null } | null> {
    // Keys are generated here (uuid + ext) — reject anything else so a
    // tampered row can't point outside the recordings folder.
    if (!/^[0-9a-f-]{36}\.[a-z0-9]+$/i.test(key)) return null;
    const path = join(this.dir, key);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) return null;
    const range = parseByteRange(rangeHeader, info.size);
    return { stream: createReadStream(path, range ?? undefined), size: info.size, range };
  }

  /** Keys of the files last written more than `olderThanMs` ago. */
  async listKeys(olderThanMs: number): Promise<string[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const cutoff = Date.now() - olderThanMs;
    const keys: string[] = [];
    for (const name of names) {
      const info = await stat(join(this.dir, name)).catch(() => null);
      if (info?.isFile() && info.mtimeMs < cutoff) keys.push(name);
    }
    return keys;
  }
}
