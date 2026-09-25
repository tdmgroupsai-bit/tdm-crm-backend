import { Injectable, Logger } from '@nestjs/common';
import { Lead, NotificationType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { formatLeadNumber } from './lead-dedup.service';

// Everyone who oversees the whole lead pipeline — both roles see every lead
// in the org, so both hear about every new one.
const LEAD_CAPTURE_RECIPIENT_ROLES: UserRole[] = [UserRole.ADMIN, UserRole.MANAGER];

export interface LeadAssignmentContext {
  /** How the lead reached them, e.g. "auto-assigned from Magic Bricks" or "assigned by a@b.com". */
  how: string;
  /** Whoever did the assigning — no notification when they assigned the lead to themselves. */
  actorId?: string | null;
  reassigned?: boolean;
}

/**
 * In-app notifications for the lead pipeline:
 *  - LEAD_CAPTURED: every active Admin and Manager in the org, whenever a new
 *    lead is saved from any channel (portal webhook, WhatsApp, manual entry)
 *  - LEAD_ASSIGNED: the team member a lead is allocated to — auto-allocation
 *    on capture, a manual (re)assignment, or a lost-lead reshuffle
 *
 * Best-effort on purpose: the lead is already saved when these run, so a
 * failure is logged, not thrown — a portal webhook must not 500 (and be
 * retried into a "re-enquiry") just because a notification wasn't written.
 */
@Injectable()
export class LeadNotificationsService {
  private readonly logger = new Logger(LeadNotificationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * @param channel Where the lead came from, e.g. "Magic Bricks" or "manual entry by a@b.com".
   * @param capturedById Whoever keyed the lead in by hand — they already know about it.
   */
  async notifyCaptured(lead: Lead, channel: string, capturedById?: string | null): Promise<void> {
    try {
      const recipients = await this.prisma.user.findMany({
        where: {
          organizationId: lead.organizationId,
          role: { in: LEAD_CAPTURE_RECIPIENT_ROLES },
          isActive: true,
          isDeleted: false,
          // The assignee gets the more specific LEAD_ASSIGNED instead.
          id: { notIn: [capturedById, lead.assignedToId].filter((id): id is string => !!id) },
        },
        select: { id: true },
      });
      if (recipients.length === 0) return;

      const assignee = lead.assignedToId
        ? await this.prisma.user.findUnique({
            where: { id: lead.assignedToId },
            select: { firstName: true, lastName: true },
          })
        : null;

      await this.prisma.notification.createMany({
        data: recipients.map(({ id }) => ({
          organizationId: lead.organizationId,
          userId: id,
          type: NotificationType.LEAD_CAPTURED,
          title: `New lead: ${lead.fullName}`,
          message: `${formatLeadNumber(lead.leadNumber)} came in via ${channel} — ${
            assignee ? `assigned to ${assignee.firstName} ${assignee.lastName}` : 'not assigned yet, needs allocation'
          }.`,
          leadId: lead.id,
        })),
      });
    } catch (error) {
      this.logger.warn(`Could not send lead-captured notifications for lead ${lead.id}: ${error}`);
    }
  }

  async notifyAssigned(lead: Lead, { how, actorId, reassigned }: LeadAssignmentContext): Promise<void> {
    if (!lead.assignedToId || lead.assignedToId === actorId) return;

    try {
      await this.prisma.notification.create({
        data: {
          organizationId: lead.organizationId,
          userId: lead.assignedToId,
          type: NotificationType.LEAD_ASSIGNED,
          title: reassigned ? `Lead reassigned to you: ${lead.fullName}` : `New lead assigned to you: ${lead.fullName}`,
          message: `${formatLeadNumber(lead.leadNumber)} · ${lead.phone} — ${how}.`,
          leadId: lead.id,
        },
      });
    } catch (error) {
      this.logger.warn(`Could not send lead-assigned notification for lead ${lead.id}: ${error}`);
    }
  }
}
