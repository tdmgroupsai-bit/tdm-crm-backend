import { BadRequestException, Injectable } from '@nestjs/common';
import { LeadActivityType, LeadStatus, NotificationType, Prisma, TaskStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';

type Db = PrismaService | Prisma.TransactionClient;

/** Leads someone is still working: not converted, not lost. */
export const OPEN_LEAD_STATUSES: LeadStatus[] = [LeadStatus.NEW, LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS];

export interface Receiver {
  id: string;
  firstName: string;
  lastName: string;
}

export interface RedistributionResult {
  moved: number;
  perReceiver: { userId: string; name: string; count: number }[];
}

/**
 * Hands a person's open leads to others when they move team or are
 * deactivated: all to one person, or round robin across a team (starting
 * with whoever holds the fewest open leads). Each lead gets a REASSIGNED
 * timeline entry and its open follow-up To-Dos follow it.
 */
@Injectable()
export class LeadRedistributionService {
  constructor(private readonly prisma: PrismaService) {}

  async openLeadIds(holderId: string, db: Db = this.prisma): Promise<string[]> {
    const leads = await db.lead.findMany({
      where: { assignedToId: holderId, status: { in: OPEN_LEAD_STATUSES } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    return leads.map((l) => l.id);
  }

  /** Active people in `teamUserIds` who receive leads, never `excludeIds`. */
  async receiversIn(organizationId: string, teamUserIds: string[], excludeIds: string[], db: Db = this.prisma): Promise<Receiver[]> {
    return db.user.findMany({
      where: {
        organizationId,
        id: { in: teamUserIds, notIn: excludeIds },
        isActive: true,
        isDeleted: false,
        designation: { receivesLeads: true },
      },
      select: { id: true, firstName: true, lastName: true },
      orderBy: { firstName: 'asc' },
    });
  }

  async redistribute(
    actor: AuthenticatedUser,
    fromUser: Receiver,
    leadIds: string[],
    receivers: Receiver[],
    reason: string,
    db: Db = this.prisma,
  ): Promise<RedistributionResult> {
    if (leadIds.length === 0) return { moved: 0, perReceiver: [] };
    if (receivers.length === 0) {
      throw new BadRequestException('There is nobody in the team to give these leads to');
    }

    // Fewest open leads first, so the rotation evens the load out.
    const loads = await db.lead.groupBy({
      by: ['assignedToId'],
      where: { assignedToId: { in: receivers.map((r) => r.id) }, status: { in: OPEN_LEAD_STATUSES } },
      _count: { _all: true },
    });
    const load = new Map(loads.map((l) => [l.assignedToId, l._count._all]));
    const order = [...receivers].sort((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0));

    const byReceiver = new Map<string, string[]>();
    leadIds.forEach((leadId, i) => {
      const r = order[i % order.length];
      byReceiver.set(r.id, [...(byReceiver.get(r.id) ?? []), leadId]);
    });

    const now = new Date();
    for (const [receiverId, ids] of byReceiver) {
      const receiver = order.find((r) => r.id === receiverId)!;
      await db.lead.updateMany({ where: { id: { in: ids } }, data: { assignedToId: receiverId, assignedAt: now } });
      await db.task.updateMany({
        where: { leadId: { in: ids }, autoFromLead: true, status: TaskStatus.PENDING },
        data: { userId: receiverId },
      });
      await db.leadActivityLog.createMany({
        data: ids.map((leadId) => ({
          leadId,
          type: LeadActivityType.REASSIGNED,
          description: `Lead reassigned from ${fromUser.firstName} ${fromUser.lastName} to ${receiver.firstName} ${receiver.lastName} (${reason}) by ${actor.email}`,
          performedById: actor.userId,
          metadata: { previousAssigneeId: fromUser.id, newAssigneeId: receiverId, reason },
        })),
      });
      await db.notification.create({
        data: {
          organizationId: actor.organizationId,
          userId: receiverId,
          type: NotificationType.LEAD_ASSIGNED,
          title: `${ids.length} lead${ids.length === 1 ? '' : 's'} assigned to you`,
          message: `Taken over from ${fromUser.firstName} ${fromUser.lastName} — ${reason}.`,
        },
      });
    }

    return {
      moved: leadIds.length,
      perReceiver: [...byReceiver].map(([userId, ids]) => {
        const r = order.find((o) => o.id === userId)!;
        return { userId, name: `${r.firstName} ${r.lastName}`, count: ids.length };
      }),
    };
  }
}
