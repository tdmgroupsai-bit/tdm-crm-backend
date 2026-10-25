import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { MailService } from '../../mail/mail.service';
import { formatBusinessDateTime } from '../../../common/utils/business-date.util';

const PRIORITY_LABELS: Record<string, string> = {
  NORMAL: 'Normal',
  URGENT: 'Urgent',
  VERY_URGENT: 'Very urgent',
  TOP_PRIORITY: 'Top priority',
};

/**
 * Emails a task's assignee at their registered address — when a reminder
 * fires and when the task is assigned or reassigned to them. Alongside the
 * in-app notification, never instead of it: a failed email is logged and
 * swallowed, so it can't hold up or undo the reminder or the assignment.
 */
@Injectable()
export class TaskEmailService {
  private readonly logger = new Logger(TaskEmailService.name);
  private readonly todoUrl: string | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    config: ConfigService,
  ) {
    // Same source as the links in invite emails: the last CORS origin is the deployed frontend.
    const origins = (config.get<string>('CORS_ORIGINS') ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    const frontend = origins[origins.length - 1];
    this.todoUrl = frontend ? `${frontend.replace(/\/$/, '')}/todo` : null;
  }

  async send(taskId: string, kind: 'reminder' | 'assigned' | 'reassigned', summary: string): Promise<void> {
    try {
      if (!this.mail.isConfigured) return;

      const task = await this.prisma.task.findUnique({
        where: { id: taskId },
        include: {
          user: { select: { email: true, firstName: true, lastName: true, isActive: true } },
          createdBy: { select: { id: true, firstName: true, lastName: true } },
          organization: { select: { name: true } },
          lead: { select: { fullName: true, phone: true } },
        },
      });
      if (!task || !task.user.isActive || !task.user.email) return;

      const delegated = task.createdById !== task.userId;
      await this.mail.sendTaskNotice({
        to: task.user.email,
        name: task.user.firstName,
        orgName: task.organization.name,
        kind,
        summary,
        taskTitle: task.title,
        description: task.description?.trim() || null,
        dueText: task.dueAt ? formatBusinessDateTime(task.dueAt) : null,
        priority: PRIORITY_LABELS[task.priority] ?? task.priority,
        leadText: task.lead ? `${task.lead.fullName} (${task.lead.phone})` : null,
        assignedBy: delegated ? `${task.createdBy.firstName} ${task.createdBy.lastName}` : null,
        url: this.todoUrl,
      });
    } catch (error) {
      this.logger.warn(`Task email (${kind}) for task ${taskId} not sent: ${(error as Error).message ?? error}`);
    }
  }
}
