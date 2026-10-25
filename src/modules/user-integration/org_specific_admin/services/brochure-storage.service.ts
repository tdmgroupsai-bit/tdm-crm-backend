import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { createReadStream, ReadStream } from 'fs';
import { mkdir, stat, unlink, writeFile } from 'fs/promises';
import { join, resolve } from 'path';

export const MAX_BROCHURE_BYTES = 50 * 1024 * 1024;

/** A stored file, or why it couldn't be opened (for server logs only). */
export type BrochureFile = { stream: ReadStream; size: number } | { missing: string };

export interface BrochureType {
  mimeType: string;
  ext: string;
}

// Recognised by the file's first bytes, not its name or the browser-reported
// type: brochures are served publicly with this Content-Type, so the file
// has to really be what it says.
const BROCHURE_TYPES: (BrochureType & { matches: (b: Buffer) => boolean })[] = [
  // The PDF header may sit anywhere in the first 1 KB.
  { mimeType: 'application/pdf', ext: '.pdf', matches: (b) => b.subarray(0, 1024).includes('%PDF-') },
  { mimeType: 'image/jpeg', ext: '.jpg', matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mimeType: 'image/png',
    ext: '.png',
    matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mimeType: 'image/webp',
    ext: '.webp',
    matches: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
];

/**
 * Project brochure files on the backend's local disk, under
 * UPLOADS_DIR/brochures (UPLOADS_DIR defaults to ./uploads; the Docker setup
 * mounts a volume there so files survive redeploys). Files are named by a
 * random key — the project row maps its public token to that key.
 */
@Injectable()
export class BrochureStorageService {
  private readonly logger = new Logger(BrochureStorageService.name);
  private readonly dir: string;

  constructor(config: ConfigService) {
    this.dir = resolve(config.get<string>('UPLOADS_DIR') || join(process.cwd(), 'uploads'), 'brochures');
  }

  /** Where brochure files live on this server — for log messages. */
  get directory(): string {
    return this.dir;
  }

  detectType(buffer: Buffer): BrochureType | null {
    const type = BROCHURE_TYPES.find((t) => t.matches(buffer));
    return type ? { mimeType: type.mimeType, ext: type.ext } : null;
  }

  /** Writes the file and returns its storage key. */
  async save(buffer: Buffer, type: BrochureType): Promise<string> {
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
        this.logger.warn(`Could not delete brochure file ${key}: ${error}`);
      }
    }
  }

  /** The stored file, or the reason it can't be served (missing, not a file, unreadable). */
  async open(key: string): Promise<BrochureFile> {
    const path = join(this.dir, key);
    try {
      const info = await stat(path);
      if (!info.isFile()) return { missing: `${path} exists but is not a file` };
      return { stream: createReadStream(path), size: info.size };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        missing:
          code === 'ENOENT'
            ? `${path} does not exist`
            : `${path} could not be read (${code ?? (error as Error).message})`,
      };
    }
  }

  /** Whether the file is on disk — for the startup check. */
  async exists(key: string): Promise<boolean> {
    const info = await stat(join(this.dir, key)).catch(() => null);
    return !!info?.isFile();
  }
}
