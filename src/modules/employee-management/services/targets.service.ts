import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { LeadStatus, Target, TargetMetric, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { SetTargetDto } from '../dto/set-target.dto';

interface TargetProgress {
  userId: string;
  fullName: string;
  periodYear: number;
  periodMonth: number;
  metric: TargetMetric | null;
  targetValue: number | null;
  actualValue: number | null;
  callTrackingComingSoon: boolean;
}

@Injectable()
export class TargetsService {
  constructor(private readonly prisma: PrismaService) {}

  async setTarget(actor: AuthenticatedUser, dto: SetTargetDto): Promise<Target> {
    const employee = await this.assertOwnedByManager(actor, dto.userId);

    return this.prisma.target.upsert({
      where: {
        userId_periodYear_periodMonth: {
          userId: employee.id,
          periodYear: dto.periodYear,
          periodMonth: dto.periodMonth,
        },
      },
      create: {
        organizationId: actor.organizationId,
        userId: employee.id,
        periodYear: dto.periodYear,
        periodMonth: dto.periodMonth,
        metric: dto.metric,
        targetValue: dto.targetValue,
        setById: actor.userId,
      },
      update: {
        metric: dto.metric,
        targetValue: dto.targetValue,
        setById: actor.userId,
      },
    });
  }

  async getMyProgress(actor: AuthenticatedUser, year?: number, month?: number): Promise<TargetProgress> {
    const employee = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.userId } });
    return this.buildProgress(employee.id, `${employee.firstName} ${employee.lastName}`, actor.organizationId, year, month);
  }

  /** Current-month target vs actual for one employee — caller is responsible for the access check. */
  async getProgressForEmployee(userId: string, fullName: string, organizationId: string): Promise<TargetProgress> {
    return this.buildProgress(userId, fullName, organizationId);
  }

  async getTeamProgress(actor: AuthenticatedUser, year?: number, month?: number): Promise<TargetProgress[]> {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can view their team\'s targets');
    }

    const directReports = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, managerId: actor.userId, isActive: true },
    });

    return Promise.all(
      directReports.map((member) =>
        this.buildProgress(member.id, `${member.firstName} ${member.lastName}`, actor.organizationId, year, month),
      ),
    );
  }

  private async buildProgress(
    userId: string,
    fullName: string,
    organizationId: string,
    year?: number,
    month?: number,
  ): Promise<TargetProgress> {
    const now = new Date();
    const periodYear = year ?? now.getFullYear();
    const periodMonth = month ?? now.getMonth() + 1;

    const target = await this.prisma.target.findUnique({
      where: { userId_periodYear_periodMonth: { userId, periodYear, periodMonth } },
    });

    if (!target) {
      return {
        userId,
        fullName,
        periodYear,
        periodMonth,
        metric: null,
        targetValue: null,
        actualValue: null,
        callTrackingComingSoon: false,
      };
    }

    if (target.metric === TargetMetric.CALLS) {
      // No telephony/call-tracking integration exists yet, so an actual call
      // count would be fabricated. Surface the target with no actual rather
      // than inventing a number for a feature that's still "coming soon".
      return {
        userId,
        fullName,
        periodYear,
        periodMonth,
        metric: target.metric,
        targetValue: target.targetValue,
        actualValue: null,
        callTrackingComingSoon: true,
      };
    }

    const periodStart = new Date(periodYear, periodMonth - 1, 1);
    const periodEnd = new Date(periodYear, periodMonth, 1);

    const actualValue = await this.prisma.lead.count({
      where: {
        organizationId,
        assignedToId: userId,
        status: LeadStatus.CONVERTED,
        updatedAt: { gte: periodStart, lt: periodEnd },
      },
    });

    return {
      userId,
      fullName,
      periodYear,
      periodMonth,
      metric: target.metric,
      targetValue: target.targetValue,
      actualValue,
      callTrackingComingSoon: false,
    };
  }

  private async assertOwnedByManager(actor: AuthenticatedUser, employeeId: string) {
    if (actor.role !== UserRole.MANAGER) {
      throw new ForbiddenException('Only Managers can set targets for their team');
    }

    const employee = await this.prisma.user.findFirst({
      where: { id: employeeId, organizationId: actor.organizationId, managerId: actor.userId },
    });

    if (!employee) {
      throw new NotFoundException('Employee not found under your management');
    }

    return employee;
  }
}
