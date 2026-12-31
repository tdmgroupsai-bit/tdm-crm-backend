import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { NotificationType, Task, TaskPriority, TaskStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadVisibilityWhere } from '../../../common/utils/lead-scope.util';
import { isBelowActor, isOrgWide } from '../../../common/access/access.util';
import { formatBusinessDateTime } from '../../../common/utils/business-date.util';
import { TaskEmailService } from '../../notifications/services/task-email.service';
import { CreateTaskDto } from '../dto/create-task.dto';
import { UpdateTaskDto } from '../dto/update-task.dto';
import { TaskQueryDto, TaskSourceFilter } from '../dto/task-query.dto';
import { offsetsFromRows, reminderRows } from '../utils/task-reminders.util';

const TASK_INCLUDE = {
  lead: { select: { id: true, fullName: true, phone: true } },
  user: { select: { id: true, firstName: true, lastName: true, role: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true, role: true } },
  // So the edit form can show the reminders the task actually has.
  reminders: { select: { offsetMinutes: true, remindAt: true, firedAt: true }, orderBy: { remindAt: 'asc' } },
} as const;

@Injectable()
export class TasksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly taskEmails: TaskEmailService,
  ) {}

  async create(actor: AuthenticatedUser, dto: CreateTaskDto): Promise<Task> {
    if (dto.leadId) {
      await this.assertLeadInOrg(actor, dto.leadId);
    }

    const assigneeId = await this.resolveAssignee(actor, dto.assignedToId);

    const task = await this.prisma.task.create({
      data: {
        organizationId: actor.organizationId,
        userId: assigneeId,
        createdById: actor.userId,
        title: dto.title,
        description: dto.description,
        taskType: dto.taskType,
        priority: dto.priority ?? TaskPriority.NORMAL,
        dueAt: dto.dueAt ? new Date(dto.dueAt) : null,
        leadId: dto.leadId || null,
      },
      include: TASK_INCLUDE,
    });

    if (task.dueAt) {
      await this.scheduleReminders(task.id, task.dueAt, dto.reminderOffsetsMinutes);
    }

    if (assigneeId !== actor.userId) {
      await this.notifyAssignment(task, actor, false);
    }

    // Read back, so the response carries the reminders just scheduled.
    return task.dueAt ? this.prisma.task.findUniqueOrThrow({ where: { id: task.id }, include: TASK_INCLUDE }) : task;
  }

  async findMine(actor: AuthenticatedUser, query: TaskQueryDto) {
    const source = query.source ?? TaskSourceFilter.ALL;

    return this.prisma.task.findMany({
      where: {
        userId: actor.userId,
        ...(source === TaskSourceFilter.PERSONAL ? { createdById: actor.userId } : {}),
        ...(source === TaskSourceFilter.ASSIGNED_TO_ME ? { NOT: { createdById: actor.userId } } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.leadId ? { leadId: query.leadId } : {}),
        ...(query.from || query.to
          ? {
              dueAt: {
                ...(query.from ? { gte: new Date(query.from) } : {}),
                ...(query.to ? { lte: new Date(query.to) } : {}),
              },
            }
          : {}),
      },
      include: TASK_INCLUDE,
      orderBy: [{ status: 'asc' }, { priority: 'desc' }, { dueAt: 'asc' }],
    });
  }

  /** Tasks the caller has delegated to someone else (Manager/Admin view of their own assignments). */
  async findAssignedByMe(actor: AuthenticatedUser, query: TaskQueryDto) {
    return this.prisma.task.findMany({
      where: {
        organizationId: actor.organizationId,
        createdById: actor.userId,
        NOT: { userId: actor.userId },
        ...(query.status ? { status: query.status } : {}),
        ...(query.leadId ? { leadId: query.leadId } : {}),
      },
      include: TASK_INCLUDE,
      orderBy: [{ status: 'asc' }, { priority: 'desc' }, { dueAt: 'asc' }],
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    const task = await this.getAccessibleTask(actor, id);
    return this.prisma.task.findUnique({
      where: { id: task.id },
      include: { ...TASK_INCLUDE, reminders: true },
    });
  }

  async update(actor: AuthenticatedUser, id: string, dto: UpdateTaskDto): Promise<Task> {
    const existing = await this.getAccessibleTask(actor, id);

    const isOwner = existing.userId === actor.userId;
    const canManage = this.canManageTask(actor, existing);

    // Only the person who delegated the task (or the MD / a senior of the owner)
    // may reassign it or change its priority — the assignee themself
    // shouldn't be able to hand their own task off or re-rank its urgency.
    if ((dto.assignedToId || dto.priority) && !canManage) {
      throw new ForbiddenException('Only the task creator or a senior of the assignee can reassign or reprioritize this task');
    }
    if (!isOwner && !canManage) {
      throw new ForbiddenException('You do not have permission to edit this task');
    }

    if (dto.leadId) {
      await this.assertLeadInOrg(actor, dto.leadId);
    }

    const nextAssigneeId = dto.assignedToId ? await this.resolveAssignee(actor, dto.assignedToId) : existing.userId;
    const isReassignment = nextAssigneeId !== existing.userId;

    const dueAtChanged = dto.dueAt !== undefined && new Date(dto.dueAt).getTime() !== existing.dueAt?.getTime();
    const nextDueAt = dto.dueAt !== undefined ? (dto.dueAt ? new Date(dto.dueAt) : null) : existing.dueAt;

    const updated = await this.prisma.task.update({
      where: { id },
      data: {
        title: dto.title,
        description: dto.description,
        taskType: dto.taskType,
        priority: dto.priority,
        leadId: dto.leadId === '' ? null : dto.leadId,
        userId: isReassignment ? nextAssigneeId : undefined,
        dueAt: dto.dueAt !== undefined ? nextDueAt : undefined,
      },
      include: TASK_INCLUDE,
    });

    if (dueAtChanged || dto.reminderOffsetsMinutes) {
      // Only the due time moved: keep the reminders the task was set up with.
      const offsets = dto.reminderOffsetsMinutes ?? (await this.currentOffsets(id));
      await this.prisma.taskReminder.deleteMany({ where: { taskId: id, firedAt: null } });
      if (nextDueAt) {
        await this.scheduleReminders(id, nextDueAt, offsets);
      }
    }

    if (isReassignment && nextAssigneeId !== actor.userId) {
      await this.notifyAssignment(updated, actor, true);
    }

    return updated;
  }

  async complete(actor: AuthenticatedUser, id: string): Promise<Task> {
    const existing = await this.getAccessibleTask(actor, id);
    if (existing.userId !== actor.userId && !this.canManageTask(actor, existing)) {
      throw new ForbiddenException('You do not have permission to complete this task');
    }
    await this.prisma.taskReminder.deleteMany({ where: { taskId: id, firedAt: null } });
    return this.prisma.task.update({
      where: { id },
      data: { status: TaskStatus.COMPLETED, completedAt: new Date() },
      include: TASK_INCLUDE,
    });
  }

  async remove(actor: AuthenticatedUser, id: string): Promise<void> {
    const existing = await this.getAccessibleTask(actor, id);
    const isOwnerAndSelfCreated = existing.userId === actor.userId && existing.createdById === actor.userId;
    if (!isOwnerAndSelfCreated && !this.canManageTask(actor, existing)) {
      throw new ForbiddenException('You do not have permission to delete this task');
    }
    await this.prisma.task.delete({ where: { id } });
  }

  /**
   * Resolves who a task should be assigned to and authorizes the actor to do
   * so. With no `assignedToId`, the actor assigns to themself (always
   * allowed). Anyone else must be below the actor in the reporting tree, at
   * any depth; the MD / a system admin can assign to any active user in the
   * organization.
   */
  private async resolveAssignee(actor: AuthenticatedUser, assignedToId?: string): Promise<string> {
    if (!assignedToId || assignedToId === actor.userId) {
      return actor.userId;
    }

    if (!actor.access) {
      // Actors without an access profile (jobs, tests): the old role rule.
      const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
      if (!isPrivileged && actor.role !== UserRole.MANAGER) {
        throw new ForbiddenException('You do not have permission to assign tasks to other users');
      }
    } else if (!isOrgWide(actor) && !isBelowActor(actor, assignedToId)) {
      throw new ForbiddenException('You can only assign tasks to people in your team');
    }

    const target = await this.prisma.user.findFirst({
      where: {
        id: assignedToId,
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
      },
      select: { id: true, managerId: true },
    });

    if (!target) {
      throw new BadRequestException('assignedToId does not reference an active user in your organization');
    }

    if (!actor.access && actor.role === UserRole.MANAGER && target.managerId !== actor.userId) {
      throw new ForbiddenException('Managers may only assign tasks to their own direct reports');
    }

    return target.id;
  }

  /** The creator, the MD / a system admin, or a senior of the assignee (anywhere above them). */
  private canManageTask(actor: AuthenticatedUser, task: Task & { user?: { managerId?: string | null } }): boolean {
    if (task.createdById === actor.userId) return true;
    if (actor.access) return isOrgWide(actor) || isBelowActor(actor, task.userId);
    if (([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role)) return true;
    if (actor.role === UserRole.MANAGER && task.user?.managerId === actor.userId) return true;
    return false;
  }

  private async notifyAssignment(task: Task, actor: AuthenticatedUser, isReassignment: boolean): Promise<void> {
    const message = `${isReassignment ? 'Reassigned' : 'Assigned'} by ${actor.email}${task.dueAt ? ` — due ${formatBusinessDateTime(task.dueAt)}` : ''} (priority: ${task.priority})`;
    await this.prisma.notification.create({
      data: {
        organizationId: task.organizationId,
        userId: task.userId,
        type: NotificationType.TASK_ASSIGNED,
        title: isReassignment ? `Task reassigned to you: ${task.title}` : `New task assigned: ${task.title}`,
        message,
        taskId: task.id,
      },
    });
    // Not awaited: an email that's slow or fails mustn't hold up the request.
    void this.taskEmails.send(
      task.id,
      isReassignment ? 'reassigned' : 'assigned',
      task.dueAt ? `It's due ${formatBusinessDateTime(task.dueAt)}.` : 'It has no due time set.',
    );
  }

  /** Reminders before `dueAt` (see `reminderRows`); offsets left out mean the defaults. */
  private async scheduleReminders(taskId: string, dueAt: Date, offsetsMinutes?: number[]): Promise<void> {
    const reminders = reminderRows(taskId, dueAt, offsetsMinutes);
    if (reminders.length > 0) {
      await this.prisma.taskReminder.createMany({ data: reminders });
    }
  }

  /** The "before" offsets a task's reminders were set up with (fired ones included), or undefined for none recorded. */
  private async currentOffsets(taskId: string): Promise<number[] | undefined> {
    const rows = await this.prisma.taskReminder.findMany({ where: { taskId }, select: { offsetMinutes: true } });
    return offsetsFromRows(rows);
  }

  private async assertLeadInOrg(actor: AuthenticatedUser, leadId: string): Promise<void> {
    const lead = await this.prisma.lead.findFirst({
      where: {
        id: leadId,
        organizationId: actor.organizationId,
        // Only a lead the actor can see: their team's (any depth) or one they collaborate on.
        ...(actor.access || actor.role === UserRole.MANAGER ? leadVisibilityWhere(actor) : {}),
      },
    });
    if (!lead) {
      throw new BadRequestException('leadId does not reference a lead in your organization');
    }
  }

  /**
   * Fetches a task, enforcing view access: the assignee, whoever created it,
   * the MD / a system admin, or anyone above the assignee.
   */
  private async getAccessibleTask(actor: AuthenticatedUser, id: string) {
    const task = await this.prisma.task.findUnique({
      where: { id },
      include: { user: { select: { id: true, managerId: true } } },
    });
    if (!task || task.organizationId !== actor.organizationId) {
      throw new NotFoundException('Task not found');
    }

    const isOwner = task.userId === actor.userId;
    if (!isOwner && !this.canManageTask(actor, task)) {
      throw new ForbiddenException('You do not have permission to view this task');
    }

    return task;
  }
}
