import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import { LeadStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';

interface EmployeeSummary {
  userId: string;
  fullName: string;
  role: UserRole;
  activeWorkload: number;
  totalConversions: number;
  statusBreakdown: Record<LeadStatus, number>;
}

interface TeamMemberSummary {
  userId: string;
  fullName: string;
  role: UserRole;
  activeLeadCount: number;
  totalCallsMock: number;
  totalTalkTimeMinutesMock: number;
}

const ALL_STATUSES: LeadStatus[] = [
  LeadStatus.NEW,
  LeadStatus.ASSIGNED,
  LeadStatus.IN_PROGRESS,
  LeadStatus.CONVERTED,
  LeadStatus.LOST,
];

@Injectable()
export class EmployeesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Deterministically derives a plausible-looking call/talk-time metric from
   * a user id and a lead count, since no call-tracking/telephony integration
   * exists yet in this scaffold. Swap this out for real CDR-derived data
   * once a telephony integration module is added.
   */
  private mockCallMetrics(userId: string, activeLeadCount: number): { calls: number; talkTimeMinutes: number } {
    const hash = crypto.createHash('md5').update(userId).digest();
    const baseCallsPerLead = 2 + (hash[0] % 4); // 2-5 calls per active lead
    const avgCallMinutes = 3 + (hash[1] % 6); // 3-8 minutes per call
    const calls = activeLeadCount * baseCallsPerLead + (hash[2] % 5);
    const talkTimeMinutes = calls * avgCallMinutes;
    return { calls, talkTimeMinutes };
  }

  async getSummary(actor: AuthenticatedUser, employeeId: string): Promise<EmployeeSummary> {
    const employee = await this.prisma.user.findUnique({ where: { id: employeeId } });
    if (!employee || employee.organizationId !== actor.organizationId) {
      throw new NotFoundException('Employee not found');
    }

    const isSelf = employee.id === actor.userId;
const isPrivilegedViewer: boolean = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);
    const isManagerOfEmployee = actor.role === UserRole.MANAGER && employee.managerId === actor.userId;

    if (!isSelf && !isPrivilegedViewer && !isManagerOfEmployee) {
      throw new ForbiddenException('You do not have permission to view this employee summary');
    }

    const leadsByStatus = await this.prisma.lead.groupBy({
      by: ['status'],
      where: { assignedToId: employeeId, organizationId: actor.organizationId },
      _count: { _all: true },
    });

    const statusBreakdown = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<LeadStatus, number>;
    for (const row of leadsByStatus as { status: LeadStatus; _count: { _all: number } }[]) {
      statusBreakdown[row.status] = row._count._all;
    }

    return {
      userId: employee.id,
      fullName: `${employee.firstName} ${employee.lastName}`,
      role: employee.role,
      activeWorkload: statusBreakdown[LeadStatus.IN_PROGRESS],
      totalConversions: statusBreakdown[LeadStatus.CONVERTED],
      statusBreakdown,
    };
  }

  async getTeamSummary(actor: AuthenticatedUser): Promise<TeamMemberSummary[]> {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can request a team summary');
    }

    const directReports = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, managerId: actor.userId, isActive: true },
    });

    const results: TeamMemberSummary[] = [];

    for (const member of directReports) {
      const activeLeadCount = await this.prisma.lead.count({
        where: {
          organizationId: actor.organizationId,
          assignedToId: member.id,
          status: { in: [LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS] },
        },
      });

      const { calls, talkTimeMinutes } = this.mockCallMetrics(member.id, activeLeadCount);

      results.push({
        userId: member.id,
        fullName: `${member.firstName} ${member.lastName}`,
        role: member.role,
        activeLeadCount,
        totalCallsMock: calls,
        totalTalkTimeMinutesMock: talkTimeMinutes,
      });
    }

    return results;
  }
}
