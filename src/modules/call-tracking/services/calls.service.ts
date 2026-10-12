import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CallDirection, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadVisibilityWhere } from '../../../common/utils/lead-scope.util';
import { normalizePhone } from '../../lead-ingestion/services/lead-dedup.service';
import { SyncCallsDto } from '../dto/sync-calls.dto';
import { CallRecordingStorageService, MAX_RECORDING_BYTES } from './call-recording-storage.service';

// A recording is written to disk just before its row is updated, so only
// files that have sat unreferenced for a while count as orphans.
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

const CALL_SELECT = {
  id: true,
  leadId: true,
  phone: true,
  direction: true,
  startedAt: true,
  durationSeconds: true,
  recordingStorageKey: true,
  recordingSize: true,
  user: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.CallLogSelect;

type CallRow = Prisma.CallLogGetPayload<{ select: typeof CALL_SELECT }>;

const sameCallKey = (startedAt: Date, phoneNormalized: string) => `${startedAt.getTime()}|${phoneNormalized}`;

function toCallView({ recordingStorageKey, ...call }: CallRow) {
  return {
    ...call,
    // Same rule as the app: a missed/rejected call, or one logged with 0s, never connected.
    connected: (call.direction === CallDirection.INCOMING || call.direction === CallDirection.OUTGOING) && call.durationSeconds > 0,
    hasRecording: !!recordingStorageKey,
  };
}

@Injectable()
export class CallsService {
  private readonly logger = new Logger(CallsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: CallRecordingStorageService,
  ) {}

  /** The org's leads the actor may see — scoped exactly like /leads. */
  private visibleLeads(actor: AuthenticatedUser): Prisma.LeadWhereInput {
    return { AND: [{ organizationId: actor.organizationId }, leadVisibilityWhere(actor)] };
  }

  /**
   * Every number (primary and alternates, normalized) of the leads the actor
   * can see. The app keeps this list on the phone and only ever syncs or
   * records calls with these numbers, so personal calls never leave it.
   */
  async leadNumbers(actor: AuthenticatedUser): Promise<{ numbers: string[] }> {
    const leads = await this.prisma.lead.findMany({
      where: this.visibleLeads(actor),
      select: { phoneNormalized: true, alternatePhonesNormalized: true },
    });
    const numbers = new Set<string>();
    for (const lead of leads) {
      if (lead.phoneNormalized) numbers.add(lead.phoneNormalized);
      for (const n of lead.alternatePhonesNormalized) numbers.add(n);
    }
    return { numbers: [...numbers] };
  }

  /**
   * Stores a batch of calls from the phone's call log. Each number is matched
   * to a lead the actor can see here on the server — the app's own filter is
   * not trusted — and a call with anyone else is dropped. Safe to re-send: a
   * call already stored is left as it is.
   *
   * `results[i]` answers `calls[i]`: the stored call's id (and whether its
   * recording is already here), or null when it isn't a lead call.
   */
  async sync(actor: AuthenticatedUser, dto: SyncCallsDto): Promise<{ results: ({ id: string; hasRecording: boolean } | null)[] }> {
    const calls = dto.calls.map((c) => ({ ...c, startedAt: new Date(c.startedAt), phoneNormalized: normalizePhone(c.phone) }));
    const numbers = [...new Set(calls.map((c) => c.phoneNormalized).filter((n): n is string => !!n))];
    if (numbers.length === 0) return { results: calls.map(() => null) };

    const leads = await this.prisma.lead.findMany({
      where: {
        AND: [
          this.visibleLeads(actor),
          { OR: [{ phoneNormalized: { in: numbers } }, { alternatePhonesNormalized: { hasSome: numbers } }] },
        ],
      },
      select: { id: true, phoneNormalized: true, alternatePhonesNormalized: true, assignedToId: true },
      orderBy: { updatedAt: 'desc' },
    });

    // Two visible leads can share a number (one's alternate is another's
    // primary): the caller's own lead wins, then the most recently touched.
    const leadIdByNumber = new Map<string, string>();
    const ownFirst = [...leads.filter((l) => l.assignedToId === actor.userId), ...leads.filter((l) => l.assignedToId !== actor.userId)];
    for (const lead of ownFirst) {
      for (const n of [lead.phoneNormalized, ...lead.alternatePhonesNormalized]) {
        if (n && !leadIdByNumber.has(n)) leadIdByNumber.set(n, lead.id);
      }
    }

    const rows: Prisma.CallLogCreateManyInput[] = [];
    for (const call of calls) {
      const leadId = call.phoneNormalized ? leadIdByNumber.get(call.phoneNormalized) : undefined;
      if (!leadId || !call.phoneNormalized) continue;
      rows.push({
        organizationId: actor.organizationId,
        leadId,
        userId: actor.userId,
        phone: call.phone,
        phoneNormalized: call.phoneNormalized,
        direction: call.direction,
        startedAt: call.startedAt,
        durationSeconds: call.durationSeconds,
      });
    }
    if (rows.length === 0) return { results: calls.map(() => null) };

    await this.prisma.callLog.createMany({ data: rows, skipDuplicates: true });

    const stored = await this.prisma.callLog.findMany({
      where: { userId: actor.userId, startedAt: { in: rows.map((r) => r.startedAt as Date) } },
      select: { id: true, startedAt: true, phoneNormalized: true, recordingStorageKey: true },
    });
    const storedByKey = new Map(stored.map((s) => [sameCallKey(s.startedAt, s.phoneNormalized), s]));
    const matchedKeys = new Set(rows.map((r) => sameCallKey(r.startedAt as Date, r.phoneNormalized)));

    return {
      results: calls.map((call) => {
        const key = call.phoneNormalized ? sameCallKey(call.startedAt, call.phoneNormalized) : null;
        const row = key && matchedKeys.has(key) ? storedByKey.get(key) : undefined;
        return row ? { id: row.id, hasRecording: !!row.recordingStorageKey } : null;
      }),
    };
  }

  /**
   * Attaches the audio to a call. Only the user whose phone made the call
   * can upload it, and only once — re-sending after a dropped connection
   * returns the call as already stored rather than replacing the file.
   */
  async uploadRecording(actor: AuthenticatedUser, callId: string, file: Express.Multer.File | undefined) {
    if (!file) {
      throw new BadRequestException('Choose a recording file to upload');
    }
    if (file.size > MAX_RECORDING_BYTES) {
      throw new BadRequestException(`The recording must be ${MAX_RECORDING_BYTES / 1024 / 1024} MB or smaller`);
    }
    const type = this.storage.detectType(file.buffer);
    if (!type) {
      throw new BadRequestException('The recording must be an audio file (M4A, MP3, AAC, AMR, OGG, WAV or FLAC)');
    }

    const call = await this.prisma.callLog.findFirst({
      where: { id: callId, userId: actor.userId, organizationId: actor.organizationId },
      select: { id: true, recordingStorageKey: true },
    });
    if (!call) {
      throw new NotFoundException('Call not found');
    }

    if (!call.recordingStorageKey) {
      const key = await this.storage.save(file.buffer, type);
      // Guarded on "still has no recording" so two uploads racing for the
      // same call can't both attach a file — the loser's copy is removed.
      const { count } = await this.prisma.callLog.updateMany({
        where: { id: call.id, recordingStorageKey: null },
        data: {
          recordingStorageKey: key,
          recordingMimeType: type.mimeType,
          recordingSize: file.size,
          recordingUploadedAt: new Date(),
        },
      });
      if (count === 0) await this.storage.delete(key);
    }

    return toCallView(await this.prisma.callLog.findUniqueOrThrow({ where: { id: call.id }, select: CALL_SELECT }));
  }

  /** A lead's calls, newest first — for anyone who can see the lead. */
  async listForLead(actor: AuthenticatedUser, leadId: string) {
    const lead = await this.prisma.lead.findFirst({
      where: { AND: [{ id: leadId }, this.visibleLeads(actor)] },
      select: { id: true },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }
    const calls = await this.prisma.callLog.findMany({
      where: { leadId: lead.id },
      select: CALL_SELECT,
      orderBy: { startedAt: 'desc' },
      take: 500,
    });
    return calls.map(toCallView);
  }

  /** The call's audio (or the byte range asked for), for anyone who can see its lead. */
  async openRecording(actor: AuthenticatedUser, callId: string, rangeHeader?: string) {
    const call = await this.prisma.callLog.findFirst({
      where: { id: callId, lead: this.visibleLeads(actor) },
      select: { id: true, startedAt: true, recordingStorageKey: true, recordingMimeType: true },
    });
    if (!call) {
      throw new NotFoundException('Call not found');
    }
    if (!call.recordingStorageKey) {
      throw new NotFoundException('This call has no recording');
    }
    const file = await this.storage.open(call.recordingStorageKey, rangeHeader);
    if (!file) {
      throw new NotFoundException('The recording file is missing from storage');
    }
    return {
      ...file,
      mimeType: call.recordingMimeType ?? 'application/octet-stream',
      fileName: `call-${call.startedAt.toISOString().replace(/[:.]/g, '-')}${call.recordingStorageKey.replace(/^[^.]*/, '')}`,
    };
  }

  /**
   * Daily clean-up of recording files whose call no longer exists — calls
   * are deleted by the database together with their lead, which leaves the
   * audio behind on disk.
   */
  @Cron('45 3 * * *')
  async purgeOrphanedRecordings(): Promise<void> {
    const keys = await this.storage.listKeys(ORPHAN_GRACE_MS);
    let removed = 0;
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const inUse = await this.prisma.callLog.findMany({
        where: { recordingStorageKey: { in: chunk } },
        select: { recordingStorageKey: true },
      });
      const keep = new Set(inUse.map((c) => c.recordingStorageKey));
      for (const key of chunk) {
        if (keep.has(key)) continue;
        await this.storage.delete(key);
        removed++;
      }
    }
    if (removed) this.logger.log(`Removed ${removed} call recording file(s) left behind by deleted leads`);
  }
}
