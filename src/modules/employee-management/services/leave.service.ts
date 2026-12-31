import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  AttendanceMarkedBy,
  AttendanceStatus,
  LeaveRequest,
  LeaveStatus,
  NotificationType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { isOrgWide } from '../../../common/access/access.util';
import { businessDateOnly, businessDaysBetween } from '../../../common/utils/business-date.util';
import { ApplyLeaveDto } from '../dto/apply-leave.dto';
import { ReviewLeaveDto } from '../dto/review-leave.dto';
import { teamMembersWhere } from '../utils/team-scope.util';

const startOfDay = businessDateOnly;
const eachDateInclusive = businessDaysBetween;

/** Longest reporting chain we walk looking for an approver (the tree is 8 levels deep). */
const MAX_CHAIN = 50;

export interface LeaveApprover {
  id: string;
  firstName: string;
  lastName: string;
  /** False when the direct manager is missing or inactive and this is the next active senior. */
  isDirectManager: boolean;
}

const APPLICANT_SELECT = { id: true, firstName: true, lastName: true, role: true } as const;

@Injectable()
export class LeaveService {
  private readonly logger = new Logger(LeaveService.name);

  constructor(private readonly prisma: PrismaService) {}

  async apply(actor: AuthenticatedUser, dto: ApplyLeaveDto): Promise<LeaveRequest> {
    const startDate = startOfDay(dto.startDate);
    const endDate = startOfDay(dto.endDate);

    if (endDate.getTime() < startDate.getTime()) {
      throw new BadRequestException('endDate must be on or after startDate');
    }

    const leave = await this.prisma.leaveRequest.create({
      data: {
        organizationId: actor.organizationId,
        userId: actor.userId,
        startDate,
        endDate,
        reason: dto.reason,
      },
    });

    await this.notifyApprover(leave);
    return leave;
  }

  async getMine(actor: AuthenticatedUser): Promise<LeaveRequest[]> {
    return this.prisma.leaveRequest.findMany({
      where: { userId: actor.userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Pending requests from everyone below the actor (the whole organization for
   * org-wide actors). Each row says who it is routed to and whether the actor
   * can decide it, so seniors see their whole team's leave but only the
   * routed approver (or an org-wide actor) acts on it.
   */
  async getTeamPending(actor: AuthenticatedUser) {
    const leaves = await this.prisma.leaveRequest.findMany({
      where: {
        status: LeaveStatus.PENDING,
        organizationId: actor.organizationId,
        user: { organizationId: actor.organizationId, ...teamMembersWhere(actor) },
      },
      include: { user: { select: APPLICANT_SELECT } },
      orderBy: { createdAt: 'asc' },
    });

    const approvers = new Map<string, LeaveApprover | null>();
    const rows = [];
    for (const leave of leaves) {
      if (!approvers.has(leave.userId)) approvers.set(leave.userId, await this.resolveApprover(leave.userId));
      const approver = approvers.get(leave.userId) ?? null;
      rows.push({ ...leave, approver, canReview: this.canReview(actor, leave.userId, approver) });
    }
    return rows;
  }

  async getOrgLeaveRequests(actor: AuthenticatedUser, status?: LeaveStatus) {
    if (!isOrgWide(actor)) {
      throw new ForbiddenException('Only the MD or a system admin can view org-wide leave requests');
    }

    return this.prisma.leaveRequest.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(status ? { status } : {}),
      },
      include: { user: { select: APPLICANT_SELECT } },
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

    await this.notifyApplicant(updated, 'approved');
    return updated;
  }

  async reject(actor: AuthenticatedUser, leaveId: string, dto: ReviewLeaveDto): Promise<LeaveRequest> {
    const leave = await this.assertReviewable(actor, leaveId);

    const updated = await this.prisma.leaveRequest.update({
      where: { id: leave.id },
      data: {
        status: LeaveStatus.REJECTED,
        reviewedById: actor.userId,
        reviewedAt: new Date(),
        reviewComment: dto.comment,
      },
    });

    await this.notifyApplicant(updated, 'rejected');
    return updated;
  }

  /**
   * Who decides this person's leave: their direct manager; if the manager is
   * missing, inactive or deleted, the next active senior up the reporting
   * line. Null at the top of the tree (the MD), where only an org-wide actor
   * (a system admin) can decide.
   */
  async resolveApprover(applicantId: string): Promise<LeaveApprover | null> {
    const applicant = await this.prisma.user.findUnique({ where: { id: applicantId }, select: { managerId: true } });
    let nextId = applicant?.managerId ?? null;
    const seen = new Set<string>([applicantId]);

    for (let hop = 0; nextId && hop < MAX_CHAIN && !seen.has(nextId); hop++) {
      seen.add(nextId);
      const senior = await this.prisma.user.findUnique({
        where: { id: nextId },
        select: { id: true, firstName: true, lastName: true, isActive: true, isDeleted: true, managerId: true },
      });
      if (!senior) return null;
      if (senior.isActive && !senior.isDeleted) {
        return { id: senior.id, firstName: senior.firstName, lastName: senior.lastName, isDirectManager: hop === 0 };
      }
      nextId = senior.managerId;
    }
    return null;
  }

  /**
   * The routed approver can decide; org-wide actors (MD, system admin) can
   * decide anyone's leave but their own — unless nobody sits above them.
   */
  private canReview(actor: AuthenticatedUser, applicantId: string, approver: LeaveApprover | null): boolean {
    if (applicantId === actor.userId) return isOrgWide(actor) && approver === null;
    if (isOrgWide(actor)) return true;
    return approver?.id === actor.userId;
  }

  private async assertReviewable(actor: AuthenticatedUser, leaveId: string): Promise<LeaveRequest> {
    const leave = await this.prisma.leaveRequest.findUnique({
      where: { id: leaveId },
      include: { user: true },
    });

    if (!leave || leave.organizationId !== actor.organizationId) {
      throw new NotFoundException('Leave request not found');
    }

    let allowed: boolean;
    if (actor.access) {
      allowed = this.canReview(actor, leave.userId, await this.resolveApprover(leave.userId));
    } else {
      // Actors without an access profile (jobs, tests): the old rule.
      const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
      const isManagerOfApplicant = actor.role === UserRole.MANAGER && leave.user.managerId === actor.userId;
      allowed = isPrivileged || isManagerOfApplicant;
    }

    if (!allowed) {
      throw new ForbiddenException(
        "Only the applicant's manager (or the next active senior when the manager is unavailable) can review this leave request",
      );
    }

    if (leave.status !== LeaveStatus.PENDING) {
      throw new BadRequestException('This leave request has already been reviewed');
    }

    return leave;
  }

  private async notifyApprover(leave: LeaveRequest): Promise<void> {
    try {
      const approver = await this.resolveApprover(leave.userId);
      if (!approver) return;
      const applicant = await this.prisma.user.findUnique({
        where: { id: leave.userId },
        select: { firstName: true, lastName: true },
      });
      const name = applicant ? `${applicant.firstName} ${applicant.lastName}`.trim() : 'A team member';
      const range = this.formatRange(leave);
      await this.prisma.notification.create({
        data: {
          organizationId: leave.organizationId,
          userId: approver.id,
          type: NotificationType.APPROVAL_REQUESTED,
          title: 'Leave request waiting for you',
          message: approver.isDirectManager
            ? `${name} applied for leave (${range}).`
            : `${name} applied for leave (${range}). Their manager is unavailable, so it has come to you as the next senior.`,
        },
      });
    } catch (err) {
      this.logger.warn(`Could not notify the approver of leave ${leave.id}: ${(err as Error).message}`);
    }
  }

  private async notifyApplicant(leave: LeaveRequest, outcome: 'approved' | 'rejected'): Promise<void> {
    try {
      await this.prisma.notification.create({
        data: {
          organizationId: leave.organizationId,
          userId: leave.userId,
          type: NotificationType.APPROVAL_DECIDED,
          title: `Leave ${outcome}`,
          message: `Your leave request (${this.formatRange(leave)}) was ${outcome}.`,
        },
      });
    } catch (err) {
      this.logger.warn(`Could not notify the applicant of leave ${leave.id}: ${(err as Error).message}`);
    }
  }

  private formatRange(leave: { startDate: Date; endDate: Date }): string {
    const start = leave.startDate.toISOString().slice(0, 10);
    const end = leave.endDate.toISOString().slice(0, 10);
    return start === end ? start : `${start} to ${end}`;
  }
}
