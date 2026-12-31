import { Injectable, Logger } from '@nestjs/common';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { HierarchyService } from '../../../common/access/hierarchy.service';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';

export interface TeamNotice {
  organizationId: string;
  type: NotificationType;
  title: string;
  message: string;
  leadId?: string;
}

/**
 * In-app notifications (which also go out as browser push — see PushService)
 * for team changes: to everyone above a person, to the MD when a system admin
 * acts, or to a hand-picked list.
 */
@Injectable()
export class TeamNotifierService {
  private readonly logger = new Logger(TeamNotifierService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchy: HierarchyService,
  ) {}

  async notifyUsers(userIds: (string | null | undefined)[], notice: TeamNotice, exceptUserId?: string): Promise<void> {
    const ids = [...new Set(userIds.filter((id): id is string => !!id && id !== exceptUserId))];
    if (ids.length === 0) return;
    try {
      await this.prisma.notification.createMany({
        data: ids.map((userId) => ({
          organizationId: notice.organizationId,
          userId,
          type: notice.type,
          title: notice.title,
          message: notice.message,
          leadId: notice.leadId,
        })),
      });
    } catch (error) {
      // A notification is never worth failing the change that caused it.
      this.logger.warn(`Could not notify ${ids.length} user(s): ${(error as Error).message}`);
    }
  }

  /** Everyone above `userId` in the reporting tree (active only). */
  async seniorIds(userId: string): Promise<string[]> {
    return (await this.hierarchy.seniors(userId)).filter((s) => s.isActive).map((s) => s.id);
  }

  async notifyChain(userId: string, notice: TeamNotice, exceptUserId?: string): Promise<void> {
    await this.notifyUsers(await this.seniorIds(userId), notice, exceptUserId);
  }

  /** Active MDs of the organization. */
  async mdIds(organizationId: string): Promise<string[]> {
    const mds = await this.prisma.user.findMany({
      where: { organizationId, isActive: true, isDeleted: false, designation: { code: 'MD' } },
      select: { id: true },
    });
    return mds.map((m) => m.id);
  }

  /**
   * A system admin's changes need no approval, but the MD hears about every
   * one. No-op when the actor isn't acting as system admin (or is the MD).
   */
  async notifyMdOfSystemAdminChange(actor: AuthenticatedUser, message: string): Promise<void> {
    if (!actor.access?.isSystemAdmin || actor.access.designationCode === 'MD') return;
    await this.notifyUsers(
      await this.mdIds(actor.organizationId),
      {
        organizationId: actor.organizationId,
        type: NotificationType.SYSTEM_ADMIN_CHANGE,
        title: 'Change made by system admin',
        message,
      },
      actor.userId,
    );
  }
}
