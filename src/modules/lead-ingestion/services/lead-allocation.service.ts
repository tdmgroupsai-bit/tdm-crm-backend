import { Injectable, Logger } from '@nestjs/common';
import { LeadAllocationMode, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

/**
 * Handles automatic assignment of newly created/ingested leads.
 *
 * Strategy is a persisted-cursor round robin: for a given rotation scope
 * (an organization, or a single project when the org is PROJECT_WISE) we
 * remember the last user a lead was handed to in `LeadAllocationState`, and
 * the next lead goes to whoever is next after them in a fixed, deterministic
 * ordering of eligible PRESALES users. This guarantees every eligible member
 * gets an equal share over time regardless of how fast they close leads.
 *
 * Isolated behind this service so the assignment algorithm can be swapped
 * out or made configurable per-organization without touching the ingestion
 * controllers/services that call it.
 */
@Injectable()
export class LeadAllocationService {
  private readonly logger = new Logger(LeadAllocationService.name);

  private readonly ELIGIBLE_ROLE: UserRole = UserRole.PRESALES;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Picks the next assignee for a newly created lead using round-robin.
   *
   * @param organizationId The lead's organization.
   * @param projectId The lead's resolved project, if any. Only used when the
   *   organization is in PROJECT_WISE mode; ignored (org-wide pool) otherwise.
   * @returns The chosen user's id, or null if there are no eligible active
   *   PRESALES team members (the lead is left in NEW status for manual
   *   assignment).
   */
  async selectAssignee(organizationId: string, projectId?: string | null): Promise<string | null> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { leadAllocationMode: true, autoAllocationEnabled: true },
    });

    if (organization && !organization.autoAllocationEnabled) {
      this.logger.log(`AutoPilot is off for org ${organizationId}; leaving lead unassigned for manual allocation`);
      return null;
    }

    const wantsProjectPool =
      organization?.leadAllocationMode === LeadAllocationMode.PROJECT_WISE && !!projectId;

    let eligibleUserIds: string[] = [];
    let scopeProjectId: string | null = null;

    if (wantsProjectPool) {
      eligibleUserIds = await this.getProjectPresalesPool(organizationId, projectId!);
      if (eligibleUserIds.length > 0) {
        scopeProjectId = projectId!;
      }
    }

    // Org-wide fallback: mode is ORG_WIDE, no project was resolved for this
    // lead, or the resolved project has nobody assigned to it yet.
    if (eligibleUserIds.length === 0) {
      eligibleUserIds = await this.getOrgWidePool(organizationId);
      scopeProjectId = null;
    }

    if (eligibleUserIds.length === 0) {
      this.logger.warn(`No eligible active PRESALES team members to auto-assign lead in org ${organizationId}`);
      return null;
    }

    return this.rotateAndPersist(organizationId, scopeProjectId, eligibleUserIds);
  }

  private async getOrgWidePool(organizationId: string): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        isDeleted: false,
        role: this.ELIGIBLE_ROLE,
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return users.map((u: { id: string }) => u.id);
  }

  private async getProjectPresalesPool(organizationId: string, projectId: string): Promise<string[]> {
    const assignments = await this.prisma.projectPresales.findMany({
      where: {
        projectId,
        presales: {
          organizationId,
          isActive: true,
          isDeleted: false,
          role: this.ELIGIBLE_ROLE,
        },
      },
      select: { presalesId: true },
      orderBy: { presalesId: 'asc' },
    });
    return assignments.map((a: { presalesId: string }) => a.presalesId);
  }

  /**
   * Advances the round-robin cursor for the given scope (organizationId +
   * projectId, where a null projectId means "org-wide") and returns the
   * next user in line.
   *
   * Runs inside a transaction and takes a row lock (`SELECT ... FOR UPDATE`)
   * on the cursor row so concurrent allocations for the same scope (e.g. two
   * webhook leads landing at the same instant) serialize instead of racing
   * and handing the same "next" slot to two different leads.
   */
  private async rotateAndPersist(
    organizationId: string,
    projectId: string | null,
    eligibleUserIds: string[],
  ): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      let state = await tx.leadAllocationState.findFirst({
        where: { organizationId, projectId },
      });

      if (!state) {
        // First lead ever for this scope: create the cursor row now. The
        // insert itself holds the row lock for the rest of this transaction.
        state = await tx.leadAllocationState.create({
          data: { organizationId, projectId, lastAssignedUserId: null },
        });
      } else {
        await tx.$queryRaw`SELECT id FROM lead_allocation_states WHERE id = ${state.id} FOR UPDATE`;
        state = await tx.leadAllocationState.findUniqueOrThrow({ where: { id: state.id } });
      }

      const lastIndex = state.lastAssignedUserId ? eligibleUserIds.indexOf(state.lastAssignedUserId) : -1;
      const nextIndex = (lastIndex + 1) % eligibleUserIds.length;
      const nextUserId = eligibleUserIds[nextIndex];

      await tx.leadAllocationState.update({
        where: { id: state.id },
        data: { lastAssignedUserId: nextUserId },
      });

      return nextUserId;
    });
  }
}
