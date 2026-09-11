import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Lead, LeadActivityType, LeadSource, LeadStatus, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { LeadAllocationService } from './lead-allocation.service';
import { LeadQueryDto } from '../dto/lead-querry-dto';

const SELF_SCOPED_ROLES: UserRole[] = [
  UserRole.AGENT,
  UserRole.PRESALES,
  UserRole.POSTSALES,
];

@Injectable()
export class LeadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
  ) {}

  async createManual(actor: AuthenticatedUser, dto: CreateLeadManualDto): Promise<Lead> {
    let assignedToId: string | null = dto.assignedToId ?? null;

    if (assignedToId) {
      const target = await this.prisma.user.findFirst({
        where: { id: assignedToId, organizationId: actor.organizationId },
      });
      if (!target) {
        throw new BadRequestException('assignedToId does not reference a user in your organization');
      }
    } else {
      assignedToId = await this.allocationService.selectAssignee(actor.organizationId);
    }

    const lead = await this.prisma.lead.create({
      data: {
        organizationId: actor.organizationId,
        source: LeadSource.MANUAL,
        fullName: dto.fullName,
        phone: dto.phone,
        email: dto.email,
        propertyInterest: dto.propertyInterest,
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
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
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead ingested from portal ${dto.source} (external id: ${dto.sourceLeadId})`,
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

  async findAll(actor: AuthenticatedUser, query: LeadQueryDto) {
    const where: Prisma.LeadWhereInput = {
      organizationId: actor.organizationId,
    };

    if (SELF_SCOPED_ROLES.includes(actor.role)) {
      where.assignedToId = actor.userId;
    }

    if (query.source) where.source = query.source;
    if (query.status) where.status = query.status;
    if (query.fromDate || query.toDate) {
      where.createdAt = {
        ...(query.fromDate ? { gte: new Date(query.fromDate) } : {}),
        ...(query.toDate ? { lte: new Date(query.toDate) } : {}),
      };
    }

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;

    const [items, total] = await Promise.all([
      this.prisma.lead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.lead.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async findOne(actor: AuthenticatedUser, id: string): Promise<Lead> {
    const lead = await this.prisma.lead.findUnique({
      where: { id },
      include: { activityLogs: { orderBy: { createdAt: 'desc' } } },
    });

    if (!lead || lead.organizationId !== actor.organizationId) {
      throw new NotFoundException('Lead not found');
    }

    return lead;
  }
}
