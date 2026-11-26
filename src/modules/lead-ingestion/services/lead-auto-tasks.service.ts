import { Injectable } from '@nestjs/common';
import { NotificationType, Prisma, TaskPriority, TaskStatus, TaskType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { formatBusinessDateTime } from '../../../common/utils/business-date.util';
import { offsetsFromRows, reminderRows } from '../../tasks/utils/task-reminders.util';
import { formatLeadNumber } from './lead-dedup.service';

/** The two kinds of To-Do task the CRM keeps for a lead by itself. */
export type LeadAutoTaskKind = typeof TaskType.FOLLOW_UP | typeof TaskType.SITE_VISIT;

type LeadForTask = {
  id: string;
  organizationId: string;
  fullName: string;
  phone: string;
  leadNumber: number;
  assignedToId: string | null;
};

const TITLES: Record<LeadAutoTaskKind, (name: string) => string> = {
  [TaskType.FOLLOW_UP]: (name) => `Follow up with ${name}`,
  [TaskType.SITE_VISIT]: (name) => `Site visit with ${name}`,
};

/**
 * Keeps a lead's next follow-up and booked site visit in My To-Do. Each lead
 * has at most one open auto task per kind (`autoFromLead`), owned by the
 * lead's assignee (or whoever set the date, while nobody is assigned). It
 * moves when the date moves, follows the lead to a new assignee, and is
 * closed when the visit is done or the lead is converted or lost.
 */
@Injectable()
export class LeadAutoTasksService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates, moves or (with `dueAt` null) cancels the lead's open task of
   * this kind. `offsetsMinutes` replaces its reminders; left out, a moved
   * task keeps the reminders it had and a new one gets the defaults.
   */
  async sync(
    kind: LeadAutoTaskKind,
    lead: LeadForTask,
    actorId: string,
    dueAt: Date | null,
    offsetsMinutes?: number[],
  ): Promise<void> {
    const existing = await this.openTask(lead.id, kind);

    if (!dueAt) {
      if (existing) await this.close([existing.id], TaskStatus.CANCELLED);
      return;
    }

    const ownerId = lead.assignedToId ?? actorId;
    const title = TITLES[kind](lead.fullName);
    const description = `${formatLeadNumber(lead.leadNumber)} · ${lead.phone}`;

    if (existing) {
      const moved = existing.dueAt?.getTime() !== dueAt.getTime();
      await this.prisma.task.update({
        where: { id: existing.id },
        data: { dueAt, userId: ownerId, title, description },
      });
      if (moved || offsetsMinutes) {
        const offsets = offsetsMinutes ?? offsetsFromRows(existing.reminders);
        await this.prisma.taskReminder.deleteMany({ where: { taskId: existing.id, firedAt: null } });
        await this.schedule(existing.id, dueAt, offsets);
      }
      if (ownerId !== existing.userId && ownerId !== actorId) {
        await this.notifyOwner(lead, existing.id, ownerId, title, dueAt);
      }
      return;
    }

    const task = await this.prisma.task.create({
      data: {
        organizationId: lead.organizationId,
        userId: ownerId,
        createdById: actorId,
        title,
        description,
        taskType: kind,
        priority: TaskPriority.NORMAL,
        dueAt,
        leadId: lead.id,
        autoFromLead: true,
      },
    });
    await this.schedule(task.id, dueAt, offsetsMinutes);
    if (ownerId !== actorId) {
      await this.notifyOwner(lead, task.id, ownerId, title, dueAt);
    }
  }

  /** Marks the lead's open task of this kind done (e.g. the site visit was recorded). */
  async complete(leadId: string, kind: LeadAutoTaskKind, client: Prisma.TransactionClient = this.prisma): Promise<void> {
    const open = await client.task.findMany({
      where: { leadId, taskType: kind, autoFromLead: true, status: TaskStatus.PENDING },
      select: { id: true },
    });
    await this.close(
      open.map((t) => t.id),
      TaskStatus.COMPLETED,
      client,
    );
  }

  /** Cancels every open auto task of the lead (it was converted or lost). */
  async cancelAll(leadId: string): Promise<void> {
    const open = await this.prisma.task.findMany({
      where: { leadId, autoFromLead: true, status: TaskStatus.PENDING },
      select: { id: true },
    });
    await this.close(
      open.map((t) => t.id),
      TaskStatus.CANCELLED,
    );
  }

  /** Hands the leads' open auto tasks to their new assignee. */
  async moveToAssignee(leadIds: string[], assigneeId: string): Promise<void> {
    if (leadIds.length === 0) return;
    await this.prisma.task.updateMany({
      where: { leadId: { in: leadIds }, autoFromLead: true, status: TaskStatus.PENDING },
      data: { userId: assigneeId },
    });
  }

  private openTask(leadId: string, kind: LeadAutoTaskKind) {
    return this.prisma.task.findFirst({
      where: { leadId, taskType: kind, autoFromLead: true, status: TaskStatus.PENDING },
      include: { reminders: { select: { offsetMinutes: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  private async close(taskIds: string[], status: TaskStatus, client: Prisma.TransactionClient = this.prisma) {
    if (taskIds.length === 0) return;
    await client.taskReminder.deleteMany({ where: { taskId: { in: taskIds }, firedAt: null } });
    await client.task.updateMany({
      where: { id: { in: taskIds } },
      data: { status, completedAt: status === TaskStatus.COMPLETED ? new Date() : null },
    });
  }

  private async schedule(taskId: string, dueAt: Date, offsetsMinutes?: number[]) {
    const rows = reminderRows(taskId, dueAt, offsetsMinutes);
    if (rows.length > 0) await this.prisma.taskReminder.createMany({ data: rows });
  }

  /** In-app notice for the person a lead's task was put on (no email). */
  private async notifyOwner(lead: LeadForTask, taskId: string, userId: string, title: string, dueAt: Date) {
    await this.prisma.notification.create({
      data: {
        organizationId: lead.organizationId,
        userId,
        type: NotificationType.TASK_ASSIGNED,
        title: `Added to your To-Do: ${title}`,
        message: `Due ${formatBusinessDateTime(dueAt)}`,
        taskId,
        leadId: lead.id,
      },
    });
  }
}
