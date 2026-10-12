import { randomUUID } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../../src/common/decorators/current-user.decorator';
import { CallRecordingStorageService } from '../../src/modules/call-tracking/services/call-recording-storage.service';
import { CallsService } from '../../src/modules/call-tracking/services/calls.service';

type Row = Record<string, any>;

export const AGENT: AuthenticatedUser = { userId: 'agent-1', email: 'agent@test.dev', role: UserRole.AGENT, organizationId: 'org-1' };

/** The first bytes of a real .m4a — enough for type detection. */
export const M4A_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64, 1)]);

export function upload(buffer: Buffer): Express.Multer.File {
  return { buffer, size: buffer.length, originalname: 'call.m4a', mimetype: 'audio/mp4' } as Express.Multer.File;
}

/**
 * Just enough of PrismaService, in memory, for CallsService. `visibleLeads`
 * stands in for the lead-visibility query: lead.findMany/findFirst return
 * from it without re-implementing the role filter (lead-scope.util owns that).
 */
export class FakePrisma {
  visibleLeads: Row[] = [];
  calls: Row[] = [];

  lead = {
    findMany: async () => this.visibleLeads,
    findFirst: async ({ where }: { where: Row }) => this.visibleLeads.find((l) => l.id === where.AND[0].id) ?? null,
  };

  callLog = {
    createMany: async ({ data }: { data: Row[] }) => {
      for (const row of data) {
        const exists = this.calls.some(
          (c) => c.userId === row.userId && c.phoneNormalized === row.phoneNormalized && c.startedAt.getTime() === row.startedAt.getTime(),
        );
        if (!exists) this.calls.push({ id: randomUUID(), recordingStorageKey: null, recordingSize: null, ...row });
      }
    },
    findMany: async ({ where }: { where: Row }) => {
      if (where.recordingStorageKey) return this.calls.filter((c) => where.recordingStorageKey.in.includes(c.recordingStorageKey));
      if (where.leadId) return this.calls.filter((c) => c.leadId === where.leadId);
      const times = (where.startedAt.in as Date[]).map((d) => d.getTime());
      return this.calls.filter((c) => c.userId === where.userId && times.includes(c.startedAt.getTime()));
    },
    findFirst: async ({ where }: { where: Row }) =>
      this.calls.find((c) => c.id === where.id && (where.userId === undefined || c.userId === where.userId)) ?? null,
    findUniqueOrThrow: async ({ where }: { where: Row }) => ({ ...this.calls.find((c) => c.id === where.id)!, user: { id: 'agent-1' } }),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const row = this.calls.find((c) => c.id === where.id && c.recordingStorageKey === where.recordingStorageKey);
      if (row) Object.assign(row, data);
      return { count: row ? 1 : 0 };
    },
  };
}

export function makeStorage() {
  const uploadsDir = mkdtempSync(join(tmpdir(), 'call-recordings-test-'));
  return { storage: new CallRecordingStorageService({ get: () => uploadsDir } as never), dir: join(uploadsDir, 'call-recordings') };
}

export function setup() {
  const prisma = new FakePrisma();
  const { storage, dir } = makeStorage();
  return { prisma, storage, dir, service: new CallsService(prisma as never, storage) };
}
