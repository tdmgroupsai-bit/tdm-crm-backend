import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { createReadStream, ReadStream } from 'fs';
import { mkdir, stat, unlink, writeFile } from 'fs/promises';
import { join, resolve } from 'path';

/** Phones send photos of a few MB; the web app also shrinks them before upload. */
export const MAX_SITE_VISIT_PHOTO_BYTES = 15 * 1024 * 1024;

export interface PhotoType {
  mimeType: string;
  ext: string;
}

// Recognised by the file's first bytes, not its name or the browser-reported
// type, since the photo is served back with this Content-Type.
const PHOTO_TYPES: (PhotoType & { matches: (b: Buffer) => boolean })[] = [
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
 * Site visit photos on the backend's local disk, under
 * UPLOADS_DIR/site-visit-photos (the same volume as project brochures, so
 * they survive redeploys). Files are named by a random key; the
 * LeadSiteVisit row holds the key. Served only to logged-in users.
 */
@Injectable()
export class SiteVisitPhotoStorageService {
  private readonly logger = new Logger(SiteVisitPhotoStorageService.name);
  private readonly dir: string;

  constructor(config: ConfigService) {
    this.dir = resolve(config.get<string>('UPLOADS_DIR') || join(process.cwd(), 'uploads'), 'site-visit-photos');
  }

  detectType(buffer: Buffer): PhotoType | null {
    const type = PHOTO_TYPES.find((t) => t.matches(buffer));
    return type ? { mimeType: type.mimeType, ext: type.ext } : null;
  }

  /** Writes the file and returns its storage key. */
  async save(buffer: Buffer, type: PhotoType): Promise<string> {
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
        this.logger.warn(`Could not delete site visit photo ${key}: ${error}`);
      }
    }
  }

  /** The stored file, or null when it's missing from disk. */
  async open(key: string): Promise<{ stream: ReadStream; size: number } | null> {
    const path = join(this.dir, key);
    const info = await stat(path).catch(() => null);
    return info?.isFile() ? { stream: createReadStream(path), size: info.size } : null;
  }
}
