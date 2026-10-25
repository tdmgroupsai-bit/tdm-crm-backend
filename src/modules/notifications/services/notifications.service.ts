import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { NotificationType, TaskStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { formatBusinessDateTime } from '../../../common/utils/business-date.util';
import { TaskEmailService } from './task-email.service';

/** A reminder that fires this long after the due time says "overdue" rather than "due now". */
const OVERDUE_AFTER_MINUTES = 15;

function formatOffset(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes / 1440 > 1 ? 's' : ''}`;
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes / 60 > 1 ? 's' : ''}`;
  return `${minutes} minute${minutes > 1 ? 's' : ''}`;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly taskEmails: TaskEmailService,
  ) {}

  async findMine(actor: AuthenticatedUser, unreadOnly?: boolean) {
    return this.prisma.notification.findMany({
      where: { userId: actor.userId, ...(unreadOnly ? { isRead: false } : {}) },
      include: { task: { select: { id: true, title: true, leadId: true, status: true } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async unreadCount(actor: AuthenticatedUser): Promise<number> {
    return this.prisma.notification.count({ where: { userId: actor.userId, isRead: false } });
  }

  async markRead(actor: AuthenticatedUser, id: string): Promise<void> {
    const notification = await this.prisma.notification.findUnique({ where: { id } });
    if (!notification) {
      throw new NotFoundException('Notification not found');
    }
    if (notification.userId !== actor.userId) {
      throw new ForbiddenException('You can only manage your own notifications');
    }
    await this.prisma.notification.update({ where: { id }, data: { isRead: true } });
  }

  async markAllRead(actor: AuthenticatedUser): Promise<void> {
    await this.prisma.notification.updateMany({
      where: { userId: actor.userId, isRead: false },
      data: { isRead: true },
    });
  }

  /**
   * Runs every 5 minutes: any TaskReminder whose remindAt has passed and
   * hasn't fired yet becomes an in-app Notification (which also goes out as
   * a push) and an email to the task's assignee — skipped if the task was
   * completed/cancelled since. Each reminder is claimed before it's sent, so
   * a slow run overlapping the next one (or a second backend instance)
   * can't send it twice.
   */
  @Cron('*/5 * * * *')
  async fireDueReminders(): Promise<void> {
    const due = await this.prisma.taskReminder.findMany({
      where: { firedAt: null, remindAt: { lte: new Date() }, task: { status: TaskStatus.PENDING } },
      include: { task: true },
      orderBy: { remindAt: 'asc' },
    });

    let fired = 0;
    for (const reminder of due) {
      const { title, message } = describeReminder(reminder.task.title, reminder.task.dueAt, reminder.offsetMinutes);

      const claimed = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.taskReminder.updateMany({
          where: { id: reminder.id, firedAt: null },
          data: { firedAt: new Date() },
        });
        if (count === 0) return false;
        await tx.notification.create({
          data: {
            organizationId: reminder.task.organizationId,
            userId: reminder.task.userId,
            type: NotificationType.TASK_REMINDER,
            title,
            message,
            taskId: reminder.taskId,
          },
        });
        return true;
      });
      if (!claimed) continue;

      fired++;
      await this.taskEmails.send(reminder.taskId, 'reminder', message);
    }

    if (fired > 0) this.logger.log(`Fired ${fired} task reminder(s)`);
  }
}

/**
 * Notification text for a reminder. Worded from the actual time left, so a
 * reminder that goes out late (the server was down) doesn't claim more time
 * than there is.
 */
export function describeReminder(
  taskTitle: string,
  dueAt: Date | null,
  offsetMinutes: number,
  now = new Date(),
): { title: string; message: string } {
  if (!dueAt) return { title: `Reminder: ${taskTitle}`, message: 'This task is due soon' };

  const when = formatBusinessDateTime(dueAt);
  const minutesLeft = (dueAt.getTime() - now.getTime()) / 60_000;
  if (minutesLeft < -OVERDUE_AFTER_MINUTES) {
    return { title: `Overdue: ${taskTitle}`, message: `Overdue — it was due ${when}` };
  }
  if (offsetMinutes === 0 || minutesLeft <= 1) {
    return { title: `Due now: ${taskTitle}`, message: `Due now (${when})` };
  }
  // The offset reads better ("1 day") than the exact minutes left, as long
  // as the reminder is on time; otherwise round what's actually left.
  const left =
    minutesLeft >= offsetMinutes - 10
      ? offsetMinutes
      : minutesLeft >= 90
        ? Math.round(minutesLeft / 60) * 60
        : Math.max(1, Math.round(minutesLeft));
  return { title: `Reminder: ${taskTitle}`, message: `Due in ${formatOffset(left)} (${when})` };
}
