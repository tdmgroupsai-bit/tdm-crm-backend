import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;

export interface SeniorInChain {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  isActive: boolean;
  depth: number;
  designationCode: string | null;
  designationName: string | null;
  level: number | null;
}

export interface ResolvedSenior {
  user: SeniorInChain;
  /** True when the designation asked for is missing in the chain and this is the next senior present. */
  isFallback: boolean;
  /** The designation that was asked for (set when isFallback). */
  missingDesignation: string | null;
}

/**
 * The reporting tree. `User.managerId` is the source of truth; the
 * `user_hierarchy` closure table is derived from it and rebuilt for the
 * whole organization whenever a reporting line changes. At a few hundred
 * people that's a few thousand rows and takes milliseconds — simpler and
 * safer than patching the closure incrementally.
 */
@Injectable()
export class HierarchyService {
  constructor(private readonly prisma: PrismaService) {}

  /** Recomputes the organization's closure table from managerId. Call inside the transaction that changed it. */
  async rebuild(organizationId: string, db: Db = this.prisma): Promise<void> {
    await db.$executeRaw`
      DELETE FROM "user_hierarchy"
      WHERE "descendantId" IN (SELECT "id" FROM "users" WHERE "organizationId" = ${organizationId})`;
    await db.$executeRaw`
      WITH RECURSIVE chain AS (
        SELECT u."id" AS descendant, u."id" AS ancestor, 0 AS depth
        FROM "users" u
        WHERE u."organizationId" = ${organizationId} AND u."isDeleted" = false AND u."role" <> 'SUPER_ADMIN'
        UNION ALL
        SELECT c.descendant, p."id", c.depth + 1
        FROM chain c
        JOIN "users" m ON m."id" = c.ancestor
        JOIN "users" p ON p."id" = m."managerId" AND p."isDeleted" = false
        WHERE c.depth < 50
      )
      INSERT INTO "user_hierarchy" ("ancestorId", "descendantId", "depth")
      SELECT ancestor, descendant, MIN(depth) FROM chain GROUP BY ancestor, descendant
      ON CONFLICT DO NOTHING`;
  }

  /** The user and everyone below them, at any depth. */
  async subtreeIds(userId: string, db: Db = this.prisma): Promise<string[]> {
    const rows = await db.userHierarchy.findMany({ where: { ancestorId: userId }, select: { descendantId: true } });
    const ids = rows.map((r) => r.descendantId);
    return ids.includes(userId) ? ids : [userId, ...ids];
  }

  async isInSubtree(ancestorId: string, userId: string, db: Db = this.prisma): Promise<boolean> {
    if (ancestorId === userId) return true;
    const row = await db.userHierarchy.findUnique({
      where: { ancestorId_descendantId: { ancestorId, descendantId: userId } },
      select: { depth: true },
    });
    return !!row;
  }

  /** Everyone above the user, nearest first (not the user themself). */
  async seniors(userId: string, db: Db = this.prisma): Promise<SeniorInChain[]> {
    const rows = await db.userHierarchy.findMany({
      where: { descendantId: userId, depth: { gt: 0 } },
      orderBy: { depth: 'asc' },
      select: {
        depth: true,
        ancestor: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            isActive: true,
            designation: { select: { code: true, name: true, level: true } },
          },
        },
      },
    });
    return rows.map((r) => ({
      id: r.ancestor.id,
      firstName: r.ancestor.firstName,
      lastName: r.ancestor.lastName,
      email: r.ancestor.email,
      isActive: r.ancestor.isActive,
      depth: r.depth,
      designationCode: r.ancestor.designation?.code ?? null,
      designationName: r.ancestor.designation?.name ?? null,
      level: r.ancestor.designation?.level ?? null,
    }));
  }

  /**
   * The vacancy rule: the nearest active senior holding `designationCode`;
   * if that designation is missing from the user's chain, the next active
   * senior who is more senior than it. Null when nobody above qualifies.
   */
  async resolveSenior(
    organizationId: string,
    userId: string,
    designationCode: string,
    db: Db = this.prisma,
  ): Promise<ResolvedSenior | null> {
    const target = await db.designation.findUnique({
      where: { organizationId_code: { organizationId, code: designationCode } },
      select: { level: true },
    });
    if (!target) return null;
    const chain = (await this.seniors(userId, db)).filter((s) => s.isActive);
    const exact = chain.find((s) => s.designationCode === designationCode);
    if (exact) return { user: exact, isFallback: false, missingDesignation: null };
    const above = chain.find((s) => s.level !== null && s.level < target.level);
    if (above) return { user: above, isFallback: true, missingDesignation: designationCode };
    return null;
  }

  /**
   * Refuses a reporting line that would create a loop (the new manager is the
   * person themself or someone below them).
   */
  async assertNoCycle(userId: string, newManagerId: string, db: Db = this.prisma): Promise<void> {
    if (userId === newManagerId || (await this.isInSubtree(userId, newManagerId, db))) {
      throw new BadRequestException('A person cannot report to themself or to someone in their own team');
    }
  }
}
