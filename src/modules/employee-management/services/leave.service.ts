import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AttendanceMarkedBy, AttendanceStatus, LeaveRequest, LeaveStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { ApplyLeaveDto } from '../dto/apply-leave.dto';
import { ReviewLeaveDto } from '../dto/review-leave.dto';

function startOfDay(input: Date | string): Date {
  const d = new Date(input);
  d.setHours(0, 0, 0, 0);
  return d;
}

function eachDateInclusive(start: Date, end: Date): Date[] {
  const dates: Date[] = [];
  const cursor = new Date(start);
  while (cursor.getTime() <= end.getTime()) {
    dates.push(new Date(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates;
}

@Injectable()
export class LeaveService {
  constructor(private readonly prisma: PrismaService) {}

  async apply(actor: AuthenticatedUser, dto: ApplyLeaveDto): Promise<LeaveRequest> {
    const startDate = startOfDay(dto.startDate);
    const endDate = startOfDay(dto.endDate);

    if (endDate.getTime() < startDate.getTime()) {
      throw new BadRequestException('endDate must be on or after startDate');
    }

    return this.prisma.leaveRequest.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        startDate,
        endDate,
        reason: dto.reason,
      },
    });
  }

  async getMine(actor: AuthenticatedUser): Promise<LeaveRequest[]> {
    return this.prisma.leaveRequest.findMany({
      where: { userId: actor.userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getTeamPending(actor: AuthenticatedUser) {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can view their team\'s pending leave requests');
    }

    return this.prisma.leaveRequest.findMany({
      where: {
        status: LeaveStatus.PENDING,
        user: { organizationId: actor.organizationId, managerId: actor.userId },
      },
      include: { user: { select: { id: true, firstName: true, lastName: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  async getOrgLeaveRequests(actor: AuthenticatedUser, status?: LeaveStatus) {
    if (!([UserRole.ADMIN, UserRole.SUPER_ADMIN] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Admins can view org-wide leave requests');
    }

    return this.prisma.leaveRequest.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(status ? { status } : {}),
      },
      include: { user: { select: { id: true, firstName: true, lastName: true, role: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async approve(actor: AuthenticatedUser, leaveId: string, dto: ReviewLeaveDto): Promise<LeaveRequest> {
    const leave = await this.assertReviewable(actor, leaveId);

    const updated = await this.prisma.leaveRequest.update({
      where: { id: leave.id },
      data: {
        status: LeaveStatus.APPROVED,
        reviewedById: actor.userId,
        reviewedAt: new Date(),
        reviewComment: dto.comment,
      },
    });

    const dates = eachDateInclusive(leave.startDate, leave.endDate);
    for (const date of dates) {
      await this.prisma.attendance.upsert({
        where: { userId_date: { userId: leave.userId, date } },
        create: {
          organizationId: leave.organizationId,
          userId: leave.userId,
          date,
          status: AttendanceStatus.ON_LEAVE,
          markedBy: AttendanceMarkedBy.MANAGER,
          leaveRequestId: leave.id,
        },
        update: {
          status: AttendanceStatus.ON_LEAVE,
          markedBy: AttendanceMarkedBy.MANAGER,
          leaveRequestId: leave.id,
        },
      });
    }

    return updated;
  }

  async reject(actor: AuthenticatedUser, leaveId: string, dto: ReviewLeaveDto): Promise<LeaveRequest> {
    const leave = await this.assertReviewable(actor, leaveId);

    return this.prisma.leaveRequest.update({
      where: { id: leave.id },
      data: {
        status: LeaveStatus.REJECTED,
        reviewedById: actor.userId,
        reviewedAt: new Date(),
        reviewComment: dto.comment,
      },
    });
  }

  private async assertReviewable(actor: AuthenticatedUser, leaveId: string): Promise<LeaveRequest> {
    const leave = await this.prisma.leaveRequest.findUnique({
      where: { id: leaveId },
      include: { user: true },
    });

    if (!leave || leave.organizationId !== actor.organizationId) {
      throw new NotFoundException('Leave request not found');
    }

    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfApplicant = actor.role === UserRole.MANAGER && leave.user.managerId === actor.userId;

    if (!isPrivileged && !isManagerOfApplicant) {
      throw new ForbiddenException('You do not have permission to review this leave request');
    }

    if (leave.status !== LeaveStatus.PENDING) {
      throw new BadRequestException('This leave request has already been reviewed');
    }

    return leave;
  }
}
