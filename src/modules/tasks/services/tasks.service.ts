import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Task, TaskStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { CreateTaskDto } from '../dto/create-task.dto';
import { UpdateTaskDto } from '../dto/update-task.dto';
import { TaskQueryDto } from '../dto/task-query.dto';

/** No reminders configured explicitly: default to 1 day + 6 hours before due. */
const DEFAULT_REMINDER_OFFSETS_MINUTES = [1440, 360];

@Injectable()
export class TasksService {
  constructor(private readonly prisma: PrismaService) {}

  async create(actor: AuthenticatedUser, dto: CreateTaskDto): Promise<Task> {
    if (dto.leadId) {
      await this.assertLeadInOrg(actor, dto.leadId);
    }

    const task = await this.prisma.task.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        createdById: actor.userId,
        title: dto.title,
        description: dto.description,
        taskType: dto.taskType,
        dueAt: dto.dueAt ? new Date(dto.dueAt) : null,
        leadId: dto.leadId,
      },
    });

    if (task.dueAt) {
      await this.scheduleReminders(task.id, task.dueAt, dto.reminderOffsetsMinutes);
    }

    return task;
  }

  async findMine(actor: AuthenticatedUser, query: TaskQueryDto) {
    return this.prisma.task.findMany({
      where: {
        userId: actor.userId,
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
      include: { lead: { select: { id: true, fullName: true, phone: true } } },
      orderBy: [{ status: 'asc' }, { dueAt: 'asc' }],
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    const task = await this.getOwnedTask(actor, id);
    return this.prisma.task.findUnique({
      where: { id: task.id },
      include: { lead: { select: { id: true, fullName: true, phone: true } }, reminders: true },
    });
  }

  async update(actor: AuthenticatedUser, id: string, dto: UpdateTaskDto): Promise<Task> {
    const existing = await this.getOwnedTask(actor, id);

    if (dto.leadId) {
      await this.assertLeadInOrg(actor, dto.leadId);
    }

    const dueAtChanged = dto.dueAt !== undefined && new Date(dto.dueAt).getTime() !== existing.dueAt?.getTime();
    const nextDueAt = dto.dueAt !== undefined ? (dto.dueAt ? new Date(dto.dueAt) : null) : existing.dueAt;

    const updated = await this.prisma.task.update({
      where: { id },
      data: {
        title: dto.title,
        description: dto.description,
        taskType: dto.taskType,
        leadId: dto.leadId,
        dueAt: dto.dueAt !== undefined ? nextDueAt : undefined,
      },
    });

    if (dueAtChanged || dto.reminderOffsetsMinutes) {
      await this.prisma.taskReminder.deleteMany({ where: { taskId: id, firedAt: null } });
      if (nextDueAt) {
        await this.scheduleReminders(id, nextDueAt, dto.reminderOffsetsMinutes);
      }
    }

    return updated;
  }

  async complete(actor: AuthenticatedUser, id: string): Promise<Task> {
    await this.getOwnedTask(actor, id);
    await this.prisma.taskReminder.deleteMany({ where: { taskId: id, firedAt: null } });
    return this.prisma.task.update({
      where: { id },
      data: { status: TaskStatus.COMPLETED, completedAt: new Date() },
    });
  }

  async remove(actor: AuthenticatedUser, id: string): Promise<void> {
    await this.getOwnedTask(actor, id);
    await this.prisma.task.delete({ where: { id } });
  }

  private async scheduleReminders(taskId: string, dueAt: Date, offsetsMinutes?: number[]): Promise<void> {
    const offsets = offsetsMinutes && offsetsMinutes.length > 0 ? offsetsMinutes : DEFAULT_REMINDER_OFFSETS_MINUTES;
    const now = new Date();

    const reminders = offsets
      .map((offsetMinutes) => ({
        taskId,
        offsetMinutes,
        remindAt: new Date(dueAt.getTime() - offsetMinutes * 60_000),
      }))
      .filter((r) => r.remindAt.getTime() > now.getTime());

    if (reminders.length > 0) {
      await this.prisma.taskReminder.createMany({ data: reminders });
    }
  }

  private async assertLeadInOrg(actor: AuthenticatedUser, leadId: string): Promise<void> {
    const lead = await this.prisma.lead.findFirst({ where: { id: leadId, organizationId: actor.organizationId } });
    if (!lead) {
      throw new BadRequestException('leadId does not reference a lead in your organization');
    }
  }

  private async getOwnedTask(actor: AuthenticatedUser, id: string): Promise<Task> {
    const task = await this.prisma.task.findUnique({ where: { id } });
    if (!task || task.organizationId !== actor.organizationId) {
      throw new NotFoundException('Task not found');
    }
    if (task.userId !== actor.userId) {
      throw new ForbiddenException('You can only manage your own tasks');
    }
    return task;
  }
}
