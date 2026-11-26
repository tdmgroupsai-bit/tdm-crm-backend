import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../prisma/prisma.service';
import { businessDateOnly } from '../../../common/utils/business-date.util';
import { periodMidpoint } from '../constants/target.constants';
import { TARGET_INCLUDE, TargetsService, TargetWithPeople } from './targets.service';

const BATCH = 200;

/**
 * Every 15 minutes: a "falling behind" alert once half of a target's period
 * has gone with less than half done (3 PM for a one-day target), and a
 * "missed" alert as soon as the period is over without it being reached.
 * Each target is checked at most once for each, even if two runs overlap.
 */
@Injectable()
export class TargetAlertsService {
  private readonly logger = new Logger(TargetAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly targets: TargetsService,
  ) {}

  @Cron('*/15 * * * *')
  async runChecks(): Promise<void> {
    try {
      await this.checkMissed();
      await this.checkBehind();
    } catch (error) {
      this.logger.error(`Target alert check failed: ${error}`);
    }
  }

  async checkMissed(now = new Date()): Promise<number> {
    const due = await this.prisma.target.findMany({
      where: { endDate: { lt: businessDateOnly(now) }, missedCheckedAt: null },
      include: TARGET_INCLUDE,
      orderBy: { endDate: 'asc' },
      take: BATCH,
    });

    let sent = 0;
    for (const target of due) {
      // A period that's over is past its half-way point too, so that check closes with it.
      const claimed = await this.claim(target.id, 'missedCheckedAt', {
        missedCheckedAt: now,
        behindCheckedAt: target.behindCheckedAt ?? now,
      });
      if (!claimed) continue;
      if (await this.alertIf('MISSED', target, now, (actual) => actual < target.targetValue)) sent++;
    }
    return sent;
  }

  async checkBehind(now = new Date()): Promise<number> {
    const today = businessDateOnly(now);
    const running = await this.prisma.target.findMany({
      where: { behindCheckedAt: null, startDate: { lte: today }, endDate: { gte: today } },
      include: TARGET_INCLUDE,
      take: BATCH * 5,
    });

    let sent = 0;
    for (const target of running) {
      if (now < periodMidpoint(target.startDate, target.endDate)) continue;
      const claimed = await this.claim(target.id, 'behindCheckedAt', { behindCheckedAt: now });
      if (!claimed) continue;
      if (await this.alertIf('BEHIND', target, now, (actual) => actual * 2 < target.targetValue)) sent++;
    }
    return sent;
  }

  /** Marks the check as done — only if no other run got there first. */
  private async claim(
    targetId: string,
    field: 'missedCheckedAt' | 'behindCheckedAt',
    data: { missedCheckedAt?: Date; behindCheckedAt?: Date },
  ): Promise<boolean> {
    const { count } = await this.prisma.target.updateMany({ where: { id: targetId, [field]: null }, data });
    return count === 1;
  }

  private async alertIf(
    kind: 'BEHIND' | 'MISSED',
    target: TargetWithPeople,
    now: Date,
    shouldAlert: (actual: number) => boolean,
  ): Promise<boolean> {
    if (!target.user.isActive || target.user.isDeleted) return false;
    try {
      const progress = await this.targets.progressFor(target, now);
      if (!shouldAlert(progress.actualValue)) return false;
      await this.targets.sendAlert(kind, target, progress);
      return true;
    } catch (error) {
      this.logger.warn(`Could not send the ${kind.toLowerCase()} alert for target ${target.id}: ${error}`);
      return false;
    }
  }
}
