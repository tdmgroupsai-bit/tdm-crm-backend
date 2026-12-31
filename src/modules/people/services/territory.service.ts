import { Injectable } from '@nestjs/common';
import { DesignationTerritory, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

type Db = PrismaService | Prisma.TransactionClient;

/**
 * Keeps region and segment inherited down the tree: an RSH keeps the region
 * they were given, an SSH the segment (and that segment's region), and
 * everyone else takes both from the person they report to.
 */
@Injectable()
export class TerritoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Re-derives region/segment for `rootUserId` and everyone below them. */
  async syncSubtree(organizationId: string, rootUserId: string, db: Db = this.prisma): Promise<void> {
    const people = await db.user.findMany({
      where: { organizationId, isDeleted: false },
      select: {
        id: true,
        managerId: true,
        regionId: true,
        segmentId: true,
        designation: { select: { territory: true } },
        segment: { select: { regionId: true } },
      },
    });
    const byId = new Map(people.map((p) => [p.id, p]));
    const children = new Map<string, typeof people>();
    for (const p of people) {
      if (!p.managerId) continue;
      const list = children.get(p.managerId) ?? [];
      list.push(p);
      children.set(p.managerId, list);
    }

    const resolved = new Map<string, { regionId: string | null; segmentId: string | null }>();
    const root = byId.get(rootUserId);
    if (!root) return;
    const manager = root.managerId ? byId.get(root.managerId) : undefined;
    const parentTerritory = manager ? { regionId: manager.regionId, segmentId: manager.segmentId } : { regionId: null, segmentId: null };

    const queue: { person: (typeof people)[number]; parent: { regionId: string | null; segmentId: string | null } }[] = [
      { person: root, parent: parentTerritory },
    ];
    const seen = new Set<string>();
    while (queue.length) {
      const { person, parent } = queue.shift()!;
      if (seen.has(person.id)) continue;
      seen.add(person.id);

      let next: { regionId: string | null; segmentId: string | null };
      const territory = person.designation?.territory ?? DesignationTerritory.NONE;
      if (territory === DesignationTerritory.REGION) {
        next = { regionId: person.regionId, segmentId: null };
      } else if (territory === DesignationTerritory.SEGMENT) {
        next = { regionId: person.segment?.regionId ?? person.regionId ?? parent.regionId, segmentId: person.segmentId };
      } else {
        next = { regionId: parent.regionId, segmentId: parent.segmentId };
      }
      if (next.regionId !== person.regionId || next.segmentId !== person.segmentId) {
        resolved.set(person.id, next);
      }
      for (const child of children.get(person.id) ?? []) queue.push({ person: child, parent: next });
    }

    for (const [id, territory] of resolved) {
      await db.user.update({ where: { id }, data: territory });
    }
  }
}
