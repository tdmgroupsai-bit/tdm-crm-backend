import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { createReadStream, createWriteStream, ReadStream } from 'fs';
import { mkdir, stat, unlink } from 'fs/promises';
import { join, resolve } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as WebReadableStream } from 'stream/web';

// WhatsApp's own caps: 100 MB for documents, 16 MB for audio/video, 5 MB images.
export const MAX_WHATSAPP_MEDIA_BYTES = 100 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/amr': '.amr',
  'video/mp4': '.mp4',
  'video/3gpp': '.3gp',
  'application/pdf': '.pdf',
};

/**
 * Inbound WhatsApp media (images, voice notes, documents…), copied out of
 * Meta onto the backend's local disk under UPLOADS_DIR/whatsapp-media — the
 * same volume as brochures and lead sheets. Files are named by a random key;
 * the WhatsAppMessage row holds the key, original name and type.
 */
@Injectable()
export class WhatsAppMediaStorageService {
  private readonly logger = new Logger(WhatsAppMediaStorageService.name);
  private readonly dir: string;

  constructor(config: ConfigService) {
    this.dir = resolve(config.get<string>('UPLOADS_DIR') || join(process.cwd(), 'uploads'), 'whatsapp-media');
  }

  /** Streams a download to disk and returns its storage key and size. */
  async save(body: ReadableStream<Uint8Array>, mimeType: string | undefined): Promise<{ key: string; size: number }> {
    const ext = EXTENSIONS[(mimeType ?? '').split(';')[0].trim()] ?? '';
    const key = `${randomUUID()}${ext}`;
    const path = join(this.dir, key);

    await mkdir(this.dir, { recursive: true });
    await pipeline(Readable.fromWeb(body as unknown as WebReadableStream), createWriteStream(path));

    const { size } = await stat(path);
    if (size > MAX_WHATSAPP_MEDIA_BYTES) {
      await unlink(path).catch(() => undefined);
      throw new Error(`Media is larger than ${MAX_WHATSAPP_MEDIA_BYTES / 1024 / 1024} MB`);
    }
    return { key, size };
  }

  /** The stored file, or null when it's missing from disk. */
  async open(key: string): Promise<{ stream: ReadStream; size: number } | null> {
    // Keys are generated here (uuid + ext) — reject anything else so a
    // tampered row can't point outside the media folder.
    if (!/^[0-9a-f-]{36}(\.[a-z0-9]+)?$/i.test(key)) return null;
    const path = join(this.dir, key);
    const info = await stat(path).catch(() => null);
    return info?.isFile() ? { stream: createReadStream(path), size: info.size } : null;
  }

  /** Best-effort: a file already gone is fine, anything else is logged, not thrown. */
  async delete(key: string): Promise<void> {
    if (!/^[0-9a-f-]{36}(\.[a-z0-9]+)?$/i.test(key)) return;
    try {
      await unlink(join(this.dir, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`Could not delete WhatsApp media file ${key}: ${error}`);
      }
    }
  }
}
