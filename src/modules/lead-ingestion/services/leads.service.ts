import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Lead, LeadActivityType, LeadSource, LeadStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { LeadAllocationService } from './lead-allocation.service';

@Injectable()
export class LeadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
  ) {}

  async createManual(actor: AuthenticatedUser, dto: CreateLeadManualDto): Promise<Lead> {
    if (dto.projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: dto.projectId, organizationId: actor.organizationId },
      });
      if (!project) {
        throw new BadRequestException('projectId does not reference a project in your organization');
      }
    }

    let assignedToId: string | null = dto.assignedToId ?? null;

    if (assignedToId) {
      const target = await this.prisma.user.findFirst({
        where: { id: assignedToId, organizationId: actor.organizationId },
      });
      if (!target) {
        throw new BadRequestException('assignedToId does not reference a user in your organization');
      }
    } else {
      assignedToId = await this.allocationService.selectAssignee(actor.organizationId, dto.projectId ?? null);
    }

    const lead = await this.prisma.lead.create({
      data: {
        organizationId: actor.organizationId,
        source: LeadSource.MANUAL,
        fullName: dto.fullName,
        phone: dto.phone,
        email: dto.email,
        projectId: dto.projectId,
        propertyInterest: dto.propertyInterest,
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead manually created by ${actor.email}${assignedToId ? ' and auto/manually assigned' : ''}`,
        performedById: actor.userId,
        metadata: { assignedToId },
      },
    });

    return lead;
  }

  /**
   * Handles inbound leads from external portals (99acres, Housing.com,
   * NoBroker, etc). Caller (the controller) is responsible for verifying the
   * portal's webhook secret/API key before this method is invoked.
   *
   * Deduplicates on (source, sourceLeadId): if a lead with the same source
   * and sourceLeadId already exists, the existing record is returned
   * unchanged rather than creating a duplicate.
   */
  async ingestFromPortal(organizationId: string, dto: PortalIngestDto): Promise<{ lead: Lead; deduplicated: boolean }> {
    const existing = await this.prisma.lead.findUnique({
      where: { source_sourceLeadId: { source: dto.source, sourceLeadId: dto.sourceLeadId } },
    });

    if (existing) {
      return { lead: existing, deduplicated: true };
    }

    const assignedToId = await this.allocationService.selectAssignee(organizationId);

    const lead = await this.prisma.lead.create({
      data: {
        organizationId,
        source: dto.source,
        sourceLeadId: dto.sourceLeadId,
        fullName: dto.fullName,
        phone: dto.phone,
        email: dto.email,
        propertyInterest: dto.propertyInterest,
        rawPayload: dto.rawPayload as any,
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead ingested from portal ${dto.source} (external id: ${dto.sourceLeadId})${assignedToId ? ' and auto-assigned' : ''}`,
        metadata: { assignedToId, source: dto.source },
      },
    });

    return { lead, deduplicated: false };
  }

  async assign(actor: AuthenticatedUser, leadId: string, assignedToId: string): Promise<Lead> {
    if (!([UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER] as UserRole[]).includes(actor.role)) {
      throw new ForbiddenException('Only Managers, Admins, or Super Admins can assign leads');
    }

    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    const target = await this.prisma.user.findFirst({
      where: { id: assignedToId, organizationId: actor.organizationId, isActive: true },
    });
    if (!target) {
      throw new BadRequestException('assignedToId does not reference an active user in your organization');
    }

    const wasAssigned = Boolean(lead.assignedToId);

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: {
        assignedToId,
        assignedAt: new Date(),
        status: lead.status === LeadStatus.NEW ? LeadStatus.ASSIGNED : lead.status,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: wasAssigned ? LeadActivityType.REASSIGNED : LeadActivityType.ASSIGNED,
        description: `Lead ${wasAssigned ? 'reassigned' : 'assigned'} to user ${assignedToId} by ${actor.email}`,
        performedById: actor.userId,
        metadata: { previousAssigneeId: lead.assignedToId, newAssigneeId: assignedToId },
      },
    });

    return updated;
  }

  async findAll(actor: AuthenticatedUser, status?: LeadStatus) {
    return this.prisma.lead.findMany({
      where: {
        organizationId: actor.organizationId,
        ...(status ? { status } : {}),
        ...(actor.role === UserRole.AGENT || actor.role === UserRole.PRESALES || actor.role === UserRole.POSTSALES
          ? { assignedToId: actor.userId }
          : {}),
      },
      include: {
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    const lead = await this.prisma.lead.findUnique({
      where: { id },
      include: {
        activityLogs: { orderBy: { createdAt: 'desc' } },
        assignedTo: { select: { id: true, firstName: true, lastName: true, email: true, role: true, managerId: true } },
      },
    });

    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    return lead;
  }

  async updateStatus(actor: AuthenticatedUser, leadId: string, newStatus: LeadStatus): Promise<Lead> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: { assignedTo: { select: { id: true, managerId: true } } },
    });
    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    const isOwnLead = lead.assignedToId === actor.userId;
    const isManagerOfAssignee = actor.role === UserRole.MANAGER && lead.assignedTo?.managerId === actor.userId;
    const isPrivileged = ([UserRole.SUPER_ADMIN, UserRole.ADMIN] as UserRole[]).includes(actor.role);

    if (!isOwnLead && !isManagerOfAssignee && !isPrivileged) {
      throw new ForbiddenException("You do not have permission to change this lead's status");
    }

    if (lead.status === newStatus) {
      throw new BadRequestException('Lead is already in this status');
    }

    const previousStatus = lead.status;

    const updated = await this.prisma.lead.update({
      where: { id: leadId },
      data: { status: newStatus },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.STATUS_UPDATED,
        description: `Status changed from ${previousStatus} to ${newStatus} by ${actor.email}`,
        performedById: actor.userId,
        metadata: { previousStatus, newStatus },
      },
    });

    return updated;
  }
}
