import { Injectable, Logger } from '@nestjs/common';
import { Lead, LeadImportAllocationMode, LeadIntakeChannel, NotificationType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { formatLeadNumber } from './lead-dedup.service';
import { isOrgWidePerson, ORG_WIDE_PEOPLE } from '../utils/lead-team.util';

export interface LeadAssignmentContext {
  /** How the lead reached them, e.g. "auto-assigned from Magic Bricks" or "assigned by a@b.com". */
  how: string;
  /** Whoever did the assigning — no notification when they assigned the lead to themselves. */
  actorId?: string | null;
  reassigned?: boolean;
}

/**
 * How many of an Excel upload's leads one person received — a presales
 * member, or a Manager (then `managerId` is their own id).
 */
export interface BulkAllocationRow {
  userId: string;
  name: string;
  managerId: string | null;
  managerName: string | null;
  count: number;
}

export interface BulkUploadSummary {
  organizationId: string;
  /** `title`: their designation, e.g. "Regional Sales Head" — the role is used when it's missing. */
  uploader: { id: string; name: string; role: UserRole; title?: string };
  allocationMode: LeadImportAllocationMode;
  /** The Managers picked to share the upload — empty when it went to every team. */
  managerNames: string[];
  fileName: string;
  createdCount: number;
  allocation: BulkAllocationRow[];
}

/** Who edited or deleted a lead, for the notification text. */
export interface LeadChangeActor {
  id: string;
  name: string;
  role: UserRole;
  /** Their designation, e.g. "Senior Relationship Manager" — the role is used when it's missing. */
  title?: string | null;
}

/** One edited field: "Phone: 98123 45678 → 98123 00000". */
export interface LeadFieldChange {
  label: string;
  from: string;
  to: string;
}

/** Several leads handed to one person in a single action (bulk assign). */
export interface BulkAssignmentSummary {
  organizationId: string;
  assigneeId: string;
  count: number;
  hotCount: number;
  /** e.g. "assigned by a@b.com". */
  how: string;
  actorId: string;
}

/** Several leads deleted in one action — a selection, or every lead from one uploaded sheet. */
export interface BulkDeletionSummary {
  organizationId: string;
  count: number;
  /** e.g. "from the sheet leads-sept.xlsx" — empty for a plain selection. */
  context: string | null;
  /** A few of the deleted leads' names, for the message. */
  sampleNames: string[];
  /** Whoever held the deleted leads — they and everyone above them hear about it too. */
  affectedUserIds: (string | null | undefined)[];
}

/** What a deleted lead held — the lead row itself is gone by the time this is sent. */
export interface DeletedLeadSnapshot {
  organizationId: string;
  leadNumber: number;
  fullName: string;
  phone: string;
  email: string | null;
  source: string;
  status: string;
  projectName: string | null;
  assignedToId: string | null;
  assigneeName: string | null;
  assigneeManagerId: string | null;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function roleLabel(role: UserRole): string {
  if (role === UserRole.SUPER_ADMIN) return 'Super Admin';
  return role.charAt(0) + role.slice(1).toLowerCase();
}

function actorLabel(actor: LeadChangeActor): string {
  return `${actor.title || roleLabel(actor.role)} ${actor.name}`;
}

const ids = (list: (string | null | undefined)[]) => [...new Set(list.filter((id): id is string => !!id))];

/** Keeps a long change list readable in the bell and in a device notification. */
function truncate(text: string, max = 600): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * In-app notifications for the lead pipeline. "Oversight" is the org-wide
 * people (the MD, system admins, Admins) plus, for a lead someone holds, every
 * senior above that person — nobody else hears about leads outside their team.
 *  - LEAD_CAPTURED: oversight, whenever a new lead is saved from any channel
 *    (portal webhook, WhatsApp, manual entry); an unassigned lead only
 *    reaches the org-wide people
 *  - LEAD_ASSIGNED: the person a lead is allocated to — auto-allocation on
 *    capture, a manual (re)assignment, or a lost-lead reshuffle
 *  - an Excel upload sends one summary per person instead of one per lead
 *    (see notifyBulkUpload)
 *  - LEAD_UPDATED / LEAD_DELETED: oversight plus the lead's assignee when
 *    someone edits or deletes a lead, with what changed or what was removed
 *  - GENERIC: someone added as a collaborator on a lead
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
   * @param actionNeeded Something only the org-wide people can sort out for this lead (e.g. its project
   *   has no team yet) — added to their notification, which is then titled as needing action.
   */
  async notifyCaptured(
    lead: Lead,
    channel: string,
    capturedById?: string | null,
    actionNeeded?: string | null,
  ): Promise<void> {
    try {
      const assignee = lead.assignedToId
        ? await this.prisma.user.findUnique({
            where: { id: lead.assignedToId },
            select: { firstName: true, lastName: true },
          })
        : null;

      // The assignee gets the more specific LEAD_ASSIGNED instead.
      const recipients = await this.oversight(lead.organizationId, [lead.assignedToId], [capturedById, lead.assignedToId]);
      if (recipients.length === 0) return;

      const isHot = lead.intakeChannel === LeadIntakeChannel.PLATFORM;
      const title = `${isHot ? 'New hot lead' : 'New lead'}: ${lead.fullName}`;
      const message = `${formatLeadNumber(lead.leadNumber)} came in via ${channel} — ${
        assignee ? `assigned to ${assignee.firstName} ${assignee.lastName}` : 'not assigned yet, needs allocation'
      }.`;

      await this.prisma.notification.createMany({
        data: recipients.map(({ id, orgWide }) => {
          const needsAction = !!actionNeeded && orgWide;
          return {
            organizationId: lead.organizationId,
            userId: id,
            type: NotificationType.LEAD_CAPTURED,
            title: needsAction ? `Action needed — ${title[0].toLowerCase()}${title.slice(1)}` : title,
            message: needsAction ? truncate(`${message} ${actionNeeded}`) : message,
            leadId: lead.id,
          };
        }),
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
   * A lead's details were edited: oversight hears exactly what changed, as
   * does the lead's assignee — whoever made the edit is left out.
   */
  async notifyDetailsUpdated(lead: Lead, actor: LeadChangeActor, changes: LeadFieldChange[]): Promise<void> {
    if (changes.length === 0) return;
    try {
      const recipients = await this.oversightIds(lead.organizationId, [lead.assignedToId], actor.id);
      if (recipients.length === 0) return;

      const summary = changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join('; ');
      await this.prisma.notification.createMany({
        data: recipients.map((userId) => ({
          organizationId: lead.organizationId,
          userId,
          type: NotificationType.LEAD_UPDATED,
          title: `Lead edited by ${actorLabel(actor)}: ${lead.fullName}`,
          message: truncate(`${formatLeadNumber(lead.leadNumber)} — ${summary}.`),
          leadId: lead.id,
        })),
      });
    } catch (error) {
      this.logger.warn(`Could not send lead-updated notifications for lead ${lead.id}: ${error}`);
    }
  }

  /**
   * A lead was deleted: oversight (plus its assignee) gets a snapshot of what
   * was removed, since the lead itself — and its timeline — no longer exist
   * to look at.
   */
  async notifyDeleted(snapshot: DeletedLeadSnapshot, actor: LeadChangeActor): Promise<void> {
    try {
      const recipients = await this.oversightIds(snapshot.organizationId, [snapshot.assignedToId], actor.id);
      if (recipients.length === 0) return;

      const details = [
        `Phone ${snapshot.phone}`,
        snapshot.email && `email ${snapshot.email}`,
        `source ${snapshot.source}`,
        snapshot.projectName && `project ${snapshot.projectName}`,
        `status ${snapshot.status}`,
        `assigned to ${snapshot.assigneeName ?? 'no one'}`,
      ].filter(Boolean);

      await this.prisma.notification.createMany({
        data: recipients.map((userId) => ({
          organizationId: snapshot.organizationId,
          userId,
          type: NotificationType.LEAD_DELETED,
          title: `Lead deleted by ${actorLabel(actor)}: ${snapshot.fullName}`,
          message: truncate(`${formatLeadNumber(snapshot.leadNumber)} — ${details.join(', ')}.`),
        })),
      });
    } catch (error) {
      this.logger.warn(`Could not send lead-deleted notifications for lead #${snapshot.leadNumber}: ${error}`);
    }
  }

  /** One notification for a whole bulk (re)assignment, rather than one per lead. */
  async notifyBulkAssigned({ organizationId, assigneeId, count, hotCount, how, actorId }: BulkAssignmentSummary): Promise<void> {
    if (count === 0 || assigneeId === actorId) return;
    try {
      await this.prisma.notification.create({
        data: {
          organizationId,
          userId: assigneeId,
          type: NotificationType.LEAD_ASSIGNED,
          title: `${plural(count, 'lead')} assigned to you`,
          message: `${hotCount > 0 ? `${hotCount} of them ${hotCount === 1 ? 'is a hot lead' : 'are hot leads'} from a platform — ` : ''}${how}.`,
        },
      });
    } catch (error) {
      this.logger.warn(`Could not send bulk-assigned notification to ${assigneeId}: ${error}`);
    }
  }

  /**
   * One summary per person when several leads are deleted at once:
   * oversight of every lead's holder, plus the holders themselves — the
   * person who deleted them is left out.
   */
  async notifyBulkDeleted(summary: BulkDeletionSummary, actor: LeadChangeActor): Promise<void> {
    if (summary.count === 0) return;
    try {
      const recipients = await this.oversightIds(summary.organizationId, summary.affectedUserIds, actor.id);
      if (recipients.length === 0) return;

      const more = summary.count - summary.sampleNames.length;
      const names = `${summary.sampleNames.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
      await this.prisma.notification.createMany({
        data: recipients.map((userId) => ({
          organizationId: summary.organizationId,
          userId,
          type: NotificationType.LEAD_DELETED,
          title: `${plural(summary.count, 'lead')} deleted by ${actorLabel(actor)}`,
          message: truncate(`${summary.context ? `${summary.context[0].toUpperCase()}${summary.context.slice(1)}: ` : ''}${names}.`),
        })),
      });
    } catch (error) {
      this.logger.warn(`Could not send bulk lead-deleted notifications: ${error}`);
    }
  }

  /**
   * Someone was added as a collaborator on a lead: they can now see and work
   * on it alongside its assignee (who keeps the credit for it).
   */
  async notifyCollaboratorAdded(
    lead: Pick<Lead, 'id' | 'organizationId' | 'leadNumber' | 'fullName'>,
    collaboratorId: string,
    actor: LeadChangeActor,
    note?: string | null,
  ): Promise<void> {
    if (collaboratorId === actor.id) return;
    try {
      await this.prisma.notification.create({
        data: {
          organizationId: lead.organizationId,
          userId: collaboratorId,
          type: NotificationType.GENERIC,
          title: `You were added as a collaborator: ${lead.fullName}`,
          message: truncate(
            `${actorLabel(actor)} added you to ${formatLeadNumber(lead.leadNumber)} — you can now see and work on it with its assignee${
              note ? `: "${note}"` : '.'
            }`,
          ),
          leadId: lead.id,
        },
      });
    } catch (error) {
      this.logger.warn(`Could not send collaborator notification for lead ${lead.id}: ${error}`);
    }
  }

  /**
   * Oversight for leads held by `holderIds`: the org-wide people, plus each
   * holder and everyone above them in the reporting tree — active users
   * only, minus `excludeIds`. With no holders, just the org-wide people.
   */
  private async oversight(
    organizationId: string,
    holderIds: (string | null | undefined)[],
    excludeIds: (string | null | undefined)[],
  ): Promise<{ id: string; orgWide: boolean }[]> {
    const holders = ids(holderIds);
    const excluded = ids(excludeIds);
    const seniors = holders.length
      ? await this.prisma.userHierarchy.findMany({
          where: { descendantId: { in: holders }, depth: { gt: 0 } },
          select: { ancestorId: true },
        })
      : [];
    const chain = ids([...holders, ...seniors.map((s) => s.ancestorId)]);

    const users = await this.prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        isDeleted: false,
        ...(excluded.length ? { id: { notIn: excluded } } : {}),
        OR: [...ORG_WIDE_PEOPLE, ...(chain.length ? [{ id: { in: chain } }] : [])],
      },
      select: { id: true, role: true, isSystemAdmin: true, designation: { select: { code: true } } },
    });
    return users.map((u) => ({ id: u.id, orgWide: isOrgWidePerson(u) }));
  }

  private async oversightIds(
    organizationId: string,
    holderIds: (string | null | undefined)[],
    excludeId: string,
  ): Promise<string[]> {
    return (await this.oversight(organizationId, holderIds, [excludeId])).map((u) => u.id);
  }

  /**
   * One summary per person for an Excel upload, rather than one
   * notification per lead: everyone who received leads hears how many they
   * got, each manager how many went to their team members, and the org-wide
   * people (other than the uploader) that the upload happened. The uploader
   * already saw all of this on their own screen, so they get nothing.
   */
  async notifyBulkUpload({
    organizationId,
    uploader,
    allocationMode,
    managerNames,
    fileName,
    createdCount,
    allocation,
  }: BulkUploadSummary): Promise<void> {
    if (createdCount === 0) return;
    const uploaderRole = uploader.title || (uploader.role === UserRole.MANAGER ? 'Manager' : 'Admin');
    const providedBy = `Provided by ${uploaderRole} ${uploader.name} via Excel upload (${fileName})`;

    try {
      const data: {
        organizationId: string;
        userId: string;
        type: NotificationType;
        title: string;
        message: string;
      }[] = allocation.filter((row) => row.userId !== uploader.id).map((row) => ({
        organizationId,
        userId: row.userId,
        type: NotificationType.LEAD_ASSIGNED,
        title: `${plural(row.count, 'new lead')} assigned to you`,
        message: `${providedBy}.`,
      }));

      // A Manager's own share was covered just above — this is about their team members'.
      const teams = new Map<string, BulkAllocationRow[]>();
      for (const row of allocation) {
        if (!row.managerId || row.managerId === uploader.id || row.managerId === row.userId) continue;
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
        where: { organizationId, isActive: true, isDeleted: false, id: { not: uploader.id }, OR: ORG_WIDE_PEOPLE },
        select: { id: true },
      });
      const assigned = allocation.reduce((sum, r) => sum + r.count, 0);
      const teamCount = new Set(allocation.map((r) => r.managerId)).size;
      const sharedAcross = {
        ALL_TEAMS: `${allocation.length} ${allocation.length === 1 ? 'person' : 'people'}`,
        MANAGERS_AND_TEAMS: plural(teamCount, 'team'),
        MANAGERS_ONLY: plural(teamCount, 'manager'),
        CUSTOM: `${allocation.length} ${allocation.length === 1 ? 'person' : 'people'} as a custom split`,
      }[allocationMode];
      const picked =
        managerNames.length > 0
          ? `. Managers picked: ${managerNames.join(', ')} — ${
              allocationMode === LeadImportAllocationMode.MANAGERS_ONLY ? 'managers only' : 'with their teams'
            }`
          : '';
      for (const { id } of admins) {
        data.push({
          organizationId,
          userId: id,
          type: NotificationType.LEAD_CAPTURED,
          title: `${plural(createdCount, 'lead')} uploaded by ${uploaderRole} ${uploader.name}`,
          message: `From ${fileName} — ${
            assigned > 0 ? `${assigned} shared across ${sharedAcross}` : 'none could be assigned yet'
          }${assigned > 0 && assigned < createdCount ? `, ${createdCount - assigned} left unassigned` : ''}${picked}.`,
        });
      }

      await this.prisma.notification.createMany({ data });
    } catch (error) {
      this.logger.warn(`Could not send bulk-upload notifications for ${fileName}: ${error}`);
    }
  }
}
