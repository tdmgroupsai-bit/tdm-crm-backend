import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LEAD_RECEIVER_WHERE } from '../lead-ingestion/utils/lead-team.util';
import { UpdateLeadAllocationSettingsDto } from './dto/update-lead-allocation-settings.dto';
import { UpdateAutoAllocationDto } from './dto/update-auto-allocation.dto';
import { AssignProjectPresalesDto } from './dto/assign-project-presales.dto';

@Injectable()
export class LeadAllocationSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSettings(organizationId: string) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        leadAllocationMode: true,
        autoAllocationEnabled: true,
        autoReallocateLostLeads: true,
        projectWisePlatformLeads: true,
      },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    return {
      mode: organization.leadAllocationMode,
      autoAllocationEnabled: organization.autoAllocationEnabled,
      autoReallocateLostLeads: organization.autoReallocateLostLeads,
      projectWisePlatformLeads: organization.projectWisePlatformLeads,
    };
  }

  async updatePlatformProjectRouting(organizationId: string, dto: UpdateAutoAllocationDto) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const updated = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { projectWisePlatformLeads: dto.enabled },
      select: { projectWisePlatformLeads: true },
    });

    return { projectWisePlatformLeads: updated.projectWisePlatformLeads };
  }

  async updateLostLeadReallocation(organizationId: string, dto: UpdateAutoAllocationDto) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const updated = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { autoReallocateLostLeads: dto.enabled },
      select: { autoReallocateLostLeads: true },
    });

    return { autoReallocateLostLeads: updated.autoReallocateLostLeads };
  }

  async updateAutoAllocation(organizationId: string, dto: UpdateAutoAllocationDto) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const updated = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { autoAllocationEnabled: dto.enabled },
      select: { autoAllocationEnabled: true },
    });

    return { autoAllocationEnabled: updated.autoAllocationEnabled };
  }

  async updateSettings(organizationId: string, dto: UpdateLeadAllocationSettingsDto) {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });

    if (!organization) {
      throw new NotFoundException('Organization not found');
    }

    const updated = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { leadAllocationMode: dto.mode },
      select: { leadAllocationMode: true },
    });

    return { mode: updated.leadAllocationMode };
  }

  async assignProjectPresales(
    organizationId: string,
    projectId: string,
    dto: AssignProjectPresalesDto,
    assignedById: string,
  ) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: { id: true },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    // Anyone who receives leads (by designation, or a legacy Presales/Agent/Manager).
    const presales = await this.prisma.user.findFirst({
      where: { AND: [LEAD_RECEIVER_WHERE, { id: dto.presalesId, organizationId }] },
      select: { id: true, firstName: true, lastName: true, email: true },
    });

    if (!presales) {
      throw new ForbiddenException('That person is not an active member of this organization who receives leads');
    }

    const existing = await this.prisma.projectPresales.findUnique({
      where: { projectId_presalesId: { projectId, presalesId: dto.presalesId } },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException('That person is already on this project’s team');
    }

    return this.prisma.projectPresales.create({
      data: { projectId, presalesId: dto.presalesId, assignedById },
      include: {
        presales: {
          select: { id: true, firstName: true, lastName: true, email: true, role: true },
        },
      },
    });
  }

  async getProjectPresales(organizationId: string, projectId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: { id: true },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    return this.prisma.projectPresales.findMany({
      where: {
        projectId,
        presales: { AND: [LEAD_RECEIVER_WHERE, { organizationId }] },
      },
      orderBy: { assignedAt: 'asc' },
      include: {
        presales: {
          select: { id: true, firstName: true, lastName: true, email: true, role: true, isActive: true },
        },
        assignedBy: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });
  }

  async removeProjectPresales(organizationId: string, projectId: string, presalesId: string) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, organizationId },
      select: { id: true },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const assignment = await this.prisma.projectPresales.findUnique({
      where: { projectId_presalesId: { projectId, presalesId } },
      select: { id: true },
    });

    if (!assignment) {
      throw new NotFoundException('That person is not on this project’s team');
    }

    await this.prisma.projectPresales.delete({ where: { id: assignment.id } });

    return { success: true, message: 'Removed from the project’s team' };
  }
}