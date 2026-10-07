import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { LeadActivityType, LeadIntakeChannel, LeadStatus, UserRole, WhatsAppAdSource } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { LeadAllocationService } from '../../lead-ingestion/services/lead-allocation.service';
import { LeadNotificationsService } from '../../lead-ingestion/services/lead-notifications.service';
import { MapAdSourceDto } from '../dto/map-ad-source.dto';
import { AdReferral } from '../utils/whatsapp-payload.util';
import { matchProjectByKeyword } from '../../lead-ingestion/utils/project-keyword.util';

/**
 * How a new WhatsApp lead's project was worked out:
 *  AD               its ad is mapped to the project
 *  AD_KEYWORD       its ad's own headline/body names the project
 *  MESSAGE_KEYWORD  the customer's first message names the project
 */
export type ProjectMatchedBy = 'AD' | 'AD_KEYWORD' | 'MESSAGE_KEYWORD';

export interface ResolvedProject {
  id: string;
  name: string;
  matchedBy: ProjectMatchedBy;
}

/** `a Click-to-WhatsApp ad ("Green Valley Plots")`, for timeline and notification text. */
export function describeAd(ad: Pick<WhatsAppAdSource, 'headline'>): string {
  return `a Click-to-WhatsApp ad${ad.headline ? ` ("${ad.headline}")` : ''}`;
}

/**
 * The Click-to-WhatsApp ads an organization's leads come from, and which
 * project each one advertises. An ad is recorded the first time it sends a
 * lead; an Admin (or the ad's own wording, see resolveProject) then maps it
 * to a project, and from then on its leads are tagged with — and, in a
 * project-wise organization, routed to the team of — that project.
 */
@Injectable()
export class WhatsAppAdSourceService {
  private readonly logger = new Logger(WhatsAppAdSourceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
    private readonly leadNotifications: LeadNotificationsService,
  ) {}

  /** Remembers the ad a message came from — its copy as last seen, and when. */
  record(organizationId: string, referral: AdReferral): Promise<WhatsAppAdSource> {
    const seen = {
      sourceType: referral.sourceType,
      // An ad's copy can be edited while it runs; a referral that omits a
      // field doesn't blank what was seen before.
      ...(referral.headline ? { headline: referral.headline } : {}),
      ...(referral.body ? { body: referral.body } : {}),
      ...(referral.sourceUrl ? { sourceUrl: referral.sourceUrl } : {}),
    };

    return this.prisma.whatsAppAdSource.upsert({
      where: { organizationId_adId: { organizationId, adId: referral.adId } },
      create: { organizationId, adId: referral.adId, ...seen },
      update: { ...seen, lastSeenAt: new Date() },
    });
  }

  /**
   * Which project a new WhatsApp enquiry is about: the ad's mapped project
   * first, then a project named by the ad's own headline/body, then one
   * named in the customer's message. An ad that names its project is mapped
   * on the spot, so it never has to be mapped by hand; a customer's message
   * only ever decides that one lead.
   */
  async resolveProject(
    organizationId: string,
    adSource: WhatsAppAdSource | null,
    messageText: string | null | undefined,
  ): Promise<ResolvedProject | null> {
    if (adSource?.projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: adSource.projectId, organizationId },
        select: { id: true, name: true },
      });
      if (project) return { ...project, matchedBy: 'AD' };
    }

    const projects = await this.prisma.project.findMany({
      where: { organizationId, isActive: true },
      select: { id: true, name: true, whatsappKeywords: true },
    });
    if (projects.length === 0) return null;

    if (adSource) {
      const named = matchProjectByKeyword(`${adSource.headline ?? ''} ${adSource.body ?? ''}`, projects);
      if (named) {
        await this.prisma.whatsAppAdSource.update({
          where: { id: adSource.id },
          data: { projectId: named.id, mappedById: null, mappedAt: new Date() },
        });
        this.logger.log(`Ad ${adSource.adId} mapped to project ${named.id} by its own wording`);
        return { id: named.id, name: named.name, matchedBy: 'AD_KEYWORD' };
      }
    }

    const mentioned = matchProjectByKeyword(messageText, projects);
    return mentioned ? { id: mentioned.id, name: mentioned.name, matchedBy: 'MESSAGE_KEYWORD' } : null;
  }

  /** Every ad seen so far — the ones still waiting to be mapped first, then the most recently active. */
  async list(actor: AuthenticatedUser) {
    const adSources = await this.prisma.whatsAppAdSource.findMany({
      where: { organizationId: actor.organizationId },
      include: {
        project: { select: { id: true, name: true } },
        mappedBy: { select: { id: true, firstName: true, lastName: true } },
        _count: { select: { leads: true } },
      },
      orderBy: { lastSeenAt: 'desc' },
    });

    const waiting = await this.prisma.lead.groupBy({
      by: ['adSourceId'],
      where: {
        organizationId: actor.organizationId,
        adSourceId: { in: adSources.map((a) => a.id) },
        assignedToId: null,
        status: LeadStatus.NEW,
      },
      _count: { _all: true },
    });
    const waitingByAd = new Map(waiting.map((w) => [w.adSourceId as string, w._count._all]));

    return adSources
      .map(({ _count, ...adSource }) => ({
        ...adSource,
        leadCount: _count.leads,
        waitingLeadCount: waitingByAd.get(adSource.id) ?? 0,
      }))
      .sort((a, b) => Number(!!a.projectId) - Number(!!b.projectId));
  }

  /**
   * Maps an ad to the project it advertises (or, with a null projectId,
   * clears the mapping). Leads already received from the ad that have no
   * project yet are tagged with it, and the ones still waiting unassigned
   * are handed out the way a new lead for that project would be.
   */
  async mapToProject(actor: AuthenticatedUser, id: string, dto: MapAdSourceDto) {
    const adSource = await this.prisma.whatsAppAdSource.findFirst({
      where: { id, organizationId: actor.organizationId },
    });
    if (!adSource) {
      throw new NotFoundException('Ad not found');
    }

    if (dto.projectId === null) {
      const cleared = await this.prisma.whatsAppAdSource.update({
        where: { id },
        data: { projectId: null, mappedById: null, mappedAt: null },
      });
      return { adSource: cleared, project: null, taggedLeads: 0, assignedLeads: 0, unassignedLeads: 0, projectManagerCount: 0 };
    }

    const project = await this.prisma.project.findFirst({
      where: { id: dto.projectId, organizationId: actor.organizationId },
      select: { id: true, name: true },
    });
    if (!project) {
      throw new BadRequestException('projectId does not reference a project in your organization');
    }

    const mapped = await this.prisma.whatsAppAdSource.update({
      where: { id },
      data: { projectId: project.id, mappedById: actor.userId, mappedAt: new Date() },
    });

    const { count: taggedLeads } = await this.prisma.lead.updateMany({
      where: { organizationId: actor.organizationId, adSourceId: id, projectId: null },
      data: { projectId: project.id },
    });

    const waiting = await this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        adSourceId: id,
        projectId: project.id,
        assignedToId: null,
        status: LeadStatus.NEW,
      },
      orderBy: { createdAt: 'asc' },
    });

    let assignedLeads = 0;
    for (const lead of waiting) {
      const { assigneeId } = await this.allocationService.allocateToManager(
        actor.organizationId,
        project.id,
        LeadIntakeChannel.WHATSAPP,
      );
      if (!assigneeId) continue;

      const assigned = await this.prisma.lead.update({
        where: { id: lead.id },
        data: { assignedToId: assigneeId, assignedAt: new Date(), status: LeadStatus.ASSIGNED },
      });
      await this.prisma.leadActivityLog.create({
        data: {
          leadId: lead.id,
          type: LeadActivityType.ASSIGNED,
          description: `Auto-assigned to a manager after ${actor.email} linked ${describeAd(mapped)} to project ${project.name}`,
          performedById: actor.userId,
          metadata: { newAssigneeId: assigneeId, projectId: project.id, adSourceId: id },
        },
      });
      await this.leadNotifications.notifyAssigned(assigned, {
        how: `auto-assigned from WhatsApp for project ${project.name}`,
        actorId: actor.userId,
      });
      assignedLeads++;
    }

    const projectManagerCount = await this.prisma.projectManager.count({
      where: { projectId: project.id, manager: { role: UserRole.MANAGER, isActive: true, isDeleted: false } },
    });

    return {
      adSource: mapped,
      project,
      taggedLeads,
      assignedLeads,
      unassignedLeads: waiting.length - assignedLeads,
      // 0 = the project has no team yet; its leads go to the org-wide rotation until it does.
      projectManagerCount,
    };
  }
}
