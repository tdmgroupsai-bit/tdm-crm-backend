import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;

/** Who a sale is credited to, fixed the moment the lead is converted. */
export interface ConversionCredit {
  convertedById: string | null;
  convertedRegionId: string | null;
  convertedSegmentId: string | null;
  /** The assignee, then everyone above them, nearest first. */
  convertedChainIds: string[];
}

/** Written when a lead leaves CONVERTED: the sale no longer counts for anyone. */
export const CLEARED_CONVERSION = {
  convertedAt: null,
  convertedById: null,
  convertedRegionId: null,
  convertedSegmentId: null,
  convertedChainIds: [],
} satisfies Prisma.LeadUpdateInput;

/**
 * The credit for a sale closed by `assigneeId`: them, their region and
 * segment, and their chain of seniors as it stands now — so a later team move
 * or reassignment doesn't move a past sale between teams.
 */
export async function conversionCredit(db: Db, assigneeId: string | null): Promise<ConversionCredit> {
  if (!assigneeId) {
    return { convertedById: null, convertedRegionId: null, convertedSegmentId: null, convertedChainIds: [] };
  }
  const [assignee, seniors] = await Promise.all([
    db.user.findUnique({ where: { id: assigneeId }, select: { regionId: true, segmentId: true } }),
    db.userHierarchy.findMany({
      where: { descendantId: assigneeId, depth: { gt: 0 } },
      orderBy: { depth: 'asc' },
      select: { ancestorId: true },
    }),
  ]);
  return {
    convertedById: assigneeId,
    convertedRegionId: assignee?.regionId ?? null,
    convertedSegmentId: assignee?.segmentId ?? null,
    convertedChainIds: [assigneeId, ...seniors.map((s) => s.ancestorId)],
  };
}
