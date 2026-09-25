import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { User } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

interface Blocker {
  label: string;
  count: number;
}

/**
 * Hard-deletes a User row from the database.
 *
 * The User table is referenced by a lot of business data (leads, tasks,
 * attendance, targets, project assignments, direct reports) with no cascade
 * rule, so a raw `prisma.user.delete()` would throw a foreign-key violation
 * for almost any account that's actually been used. Two kinds of references
 * get handled differently here:
 *  - Business data the org still needs (leads, tasks, attendance, targets,
 *    project assignments, direct reports) BLOCKS the delete — the admin has
 *    to reassign/resolve it first, there's no safe automatic choice to make.
 *  - Pure historical/log references (who performed an old audit action, who
 *    last got round-robin assigned a lead, who reviewed a leave request) get
 *    cleared automatically — either nulled out (if the column allows it) or
 *    deleted alongside the user (audit log rows, notifications), since there
 *    is no reassignment story for a log entry.
 */
@Injectable()
export class UserDeletionService {
  private readonly logger = new Logger(UserDeletionService.name);

  constructor(private readonly prisma: PrismaService) {}

  async hardDeleteUser(target: User, performedByUserId: string, reason?: string): Promise<void> {
    const id = target.id;

    const [
      assignedLeads,
      tasks,
      attendanceRecords,
      leaveRequests,
      targets,
      projectManagerAssignments,
      projectPresalesAssignments,
      directReports,
    ] = await Promise.all([
      this.prisma.lead.count({ where: { assignedToId: id } }),
      this.prisma.task.count({ where: { OR: [{ userId: id }, { createdById: id }] } }),
      this.prisma.attendance.count({ where: { userId: id } }),
      this.prisma.leaveRequest.count({ where: { userId: id } }),
      this.prisma.target.count({ where: { OR: [{ userId: id }, { setById: id }] } }),
      this.prisma.projectManager.count({ where: { managerId: id } }),
      this.prisma.projectPresales.count({ where: { presalesId: id } }),
      this.prisma.user.count({ where: { managerId: id } }),
    ]);

    const blockers: Blocker[] = [
      { label: 'assigned lead(s)', count: assignedLeads },
      { label: 'task(s)', count: tasks },
      { label: 'attendance record(s)', count: attendanceRecords },
      { label: 'leave request(s)', count: leaveRequests },
      { label: 'sales target(s)', count: targets },
      { label: 'project(s) assigned as manager', count: projectManagerAssignments },
      { label: 'project(s) assigned as presales', count: projectPresalesAssignments },
      { label: 'direct report(s)', count: directReports },
    ].filter((b) => b.count > 0);

    if (blockers.length > 0) {
      const detail = blockers.map((b) => `${b.count} ${b.label}`).join(', ');
      throw new ConflictException(
        `Cannot delete this account — it still has ${detail}. Reassign or resolve these first, then try again.`,
      );
    }

    await this.prisma.$transaction([
      // Historical references with no reassignment story — anonymize rather
      // than block on them.
      this.prisma.leadActivityLog.updateMany({ where: { performedById: id }, data: { performedById: null } }),
      this.prisma.whatsAppMessage.updateMany({ where: { sentByUserId: id }, data: { sentByUserId: null } }),
      this.prisma.leadAllocationState.updateMany({
        where: { lastAssignedUserId: id },
        data: { lastAssignedUserId: null },
      }),
      this.prisma.user.updateMany({ where: { createdById: id }, data: { createdById: null } }),
      this.prisma.leaveRequest.updateMany({ where: { reviewedById: id }, data: { reviewedById: null } }),
      this.prisma.projectManager.updateMany({ where: { assignedById: id }, data: { assignedById: null } }),
      this.prisma.projectPresales.updateMany({ where: { assignedById: id }, data: { assignedById: null } }),
      // Rows that only make sense tied to a live account — remove them
      // alongside the user rather than leaving orphaned/null-referenced log
      // entries.
      this.prisma.notification.deleteMany({ where: { userId: id } }),
      this.prisma.employeeActivity.deleteMany({ where: { userId: id } }),
      this.prisma.userAuditLog.deleteMany({ where: { OR: [{ performedById: id }, { targetUserId: id }] } }),
      this.prisma.organizationAuditLog.deleteMany({ where: { performedById: id } }),
      this.prisma.user.delete({ where: { id } }),
    ]);

    // The delete itself can't be recorded in UserAuditLog — any row pointing
    // at `id` would immediately re-block the delete it's describing (that FK
    // has no cascade/null rule). Server log is the durable record instead.
    this.logger.warn(
      `User ${id} (${target.email}, role ${target.role}) hard-deleted by ${performedByUserId}.` +
        (reason ? ` Reason: ${reason}` : ''),
    );
  }
}
