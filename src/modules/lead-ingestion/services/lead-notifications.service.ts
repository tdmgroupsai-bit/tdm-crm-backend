import { Injectable, Logger } from '@nestjs/common';
import { Lead, LeadIntakeChannel, NotificationType, UserRole } from '@prisma/client';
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

/** How many of an Excel upload's leads one presales member received. */
export interface BulkAllocationRow {
  userId: string;
  name: string;
  managerId: string | null;
  managerName: string | null;
  count: number;
}

export interface BulkUploadSummary {
  organizationId: string;
  uploader: { id: string; name: string };
  fileName: string;
  createdCount: number;
  allocation: BulkAllocationRow[];
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * In-app notifications for the lead pipeline:
 *  - LEAD_CAPTURED: every active Admin and Manager in the org, whenever a new
 *    lead is saved from any channel (portal webhook, WhatsApp, manual entry)
 *  - LEAD_ASSIGNED: the team member a lead is allocated to — auto-allocation
 *    on capture, a manual (re)assignment, or a lost-lead reshuffle
 *  - an Excel upload sends one summary per person instead of one per lead
 *    (see notifyBulkUpload)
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

      const isHot = lead.intakeChannel === LeadIntakeChannel.PLATFORM;

      await this.prisma.notification.createMany({
        data: recipients.map(({ id }) => ({
          organizationId: lead.organizationId,
          userId: id,
          type: NotificationType.LEAD_CAPTURED,
          title: `${isHot ? 'New hot lead' : 'New lead'}: ${lead.fullName}`,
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

    const isHot = lead.intakeChannel === LeadIntakeChannel.PLATFORM;
    try {
      await this.prisma.notification.create({
        data: {
          organizationId: lead.organizationId,
          userId: lead.assignedToId,
          type: NotificationType.LEAD_ASSIGNED,
          title: reassigned
            ? `${isHot ? 'Hot lead' : 'Lead'} reassigned to you: ${lead.fullName}`
            : `New ${isHot ? 'hot lead' : 'lead'} assigned to you: ${lead.fullName}`,
          message: `${formatLeadNumber(lead.leadNumber)} · ${lead.phone} — ${how}.`,
          leadId: lead.id,
        },
      });
    } catch (error) {
      this.logger.warn(`Could not send lead-assigned notification for lead ${lead.id}: ${error}`);
    }
  }

  /**
   * One summary per person for an Admin's Excel upload, rather than one
   * notification per lead: each presales member hears how many leads they
   * got, each Manager how many went to their team, and the other Admins
   * that the upload happened.
   */
  async notifyBulkUpload({ organizationId, uploader, fileName, createdCount, allocation }: BulkUploadSummary): Promise<void> {
    if (createdCount === 0) return;
    const providedBy = `Provided by Admin ${uploader.name} via Excel upload (${fileName})`;

    try {
      const data: {
        organizationId: string;
        userId: string;
        type: NotificationType;
        title: string;
        message: string;
      }[] = allocation.map((row) => ({
        organizationId,
        userId: row.userId,
        type: NotificationType.LEAD_ASSIGNED,
        title: `${plural(row.count, 'new lead')} assigned to you`,
        message: `${providedBy}.`,
      }));

      const teams = new Map<string, BulkAllocationRow[]>();
      for (const row of allocation) {
        if (!row.managerId) continue;
        teams.set(row.managerId, [...(teams.get(row.managerId) ?? []), row]);
      }
      for (const [managerId, rows] of teams) {
        const total = rows.reduce((sum, r) => sum + r.count, 0);
        data.push({
          organizationId,
          userId: managerId,
          type: NotificationType.LEAD_CAPTURED,
          title: `${plural(total, 'uploaded lead')} went to your team`,
          message: `${providedBy} — ${rows.map((r) => `${r.name}: ${r.count}`).join(', ')}.`,
        });
      }

      const admins = await this.prisma.user.findMany({
        where: { organizationId, role: UserRole.ADMIN, isActive: true, isDeleted: false, id: { not: uploader.id } },
        select: { id: true },
      });
      const assigned = allocation.reduce((sum, r) => sum + r.count, 0);
      const teamCount = new Set(allocation.map((r) => r.managerId)).size;
      for (const { id } of admins) {
        data.push({
          organizationId,
          userId: id,
          type: NotificationType.LEAD_CAPTURED,
          title: `${plural(createdCount, 'lead')} uploaded by ${uploader.name}`,
          message: `From ${fileName} — ${
            assigned > 0 ? `${assigned} shared across ${plural(teamCount, 'presales team')}` : 'none could be assigned yet'
          }${assigned > 0 && assigned < createdCount ? `, ${createdCount - assigned} left unassigned` : ''}.`,
        });
      }

      await this.prisma.notification.createMany({ data });
    } catch (error) {
      this.logger.warn(`Could not send bulk-upload notifications for ${fileName}: ${error}`);
    }
  }
}
