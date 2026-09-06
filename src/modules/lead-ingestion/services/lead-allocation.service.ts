import { Injectable, Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

/**
 * Handles automatic assignment of newly created/ingested leads.
 *
 * Strategy is intentionally isolated behind this service so the assignment
 * algorithm (round-robin, least-loaded, skills-based, geo-based, etc.) can be
 * swapped out or made configurable per-organization without touching the
 * ingestion controllers/services that call it.
 */
@Injectable()
export class LeadAllocationService {
  private readonly logger = new Logger(LeadAllocationService.name);

  // Roles eligible to receive automatically-allocated leads.
  private readonly ELIGIBLE_ROLES: UserRole[] = [UserRole.PRESALES, UserRole.AGENT];

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Selects the next eligible, active team member to receive a lead using a
   * least-currently-loaded round-robin strategy: the active team member with
   * the fewest currently open leads (status ASSIGNED or IN_PROGRESS) is
   * chosen next, which evenly distributes load over time even as team
   * members convert/close leads at different rates.
   *
   * Returns null if there are no eligible active team members (the lead is
   * left in NEW status for manual assignment).
   */
  async selectAssignee(organizationId: string): Promise<string | null> {
    const eligibleUsers = await this.prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        role: { in: this.ELIGIBLE_ROLES },
      },
      select: { id: true },
    });

    if (eligibleUsers.length === 0) {
      this.logger.warn(`No eligible active team members to auto-assign lead in org ${organizationId}`);
      return null;
    }

    const loadCounts = await this.prisma.lead.groupBy({
      by: ['assignedToId'],
      where: {
        organizationId,
        assignedToId: { in: eligibleUsers.map((u: { id: string }) => u.id) },
        status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
      },
      _count: { _all: true },
    });

    const loadMap = new Map<string, number>(eligibleUsers.map((u: { id: string }) => [u.id, 0]));
    for (const row of loadCounts) {
      if (row.assignedToId) {
        loadMap.set(row.assignedToId, row._count._all);
      }
    }

    let chosenUserId = eligibleUsers[0].id;
    let lowestLoad = Infinity;
    for (const [userId, load] of loadMap.entries()) {
      if (load < lowestLoad) {
        lowestLoad = load;
        chosenUserId = userId;
      }
    }

    return chosenUserId;
  }
}
