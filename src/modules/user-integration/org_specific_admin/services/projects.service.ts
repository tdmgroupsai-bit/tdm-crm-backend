import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { CreateProjectDto } from '../dto/create-project.dto';
import { UpdateProjectDto } from '../dto/update-project.dto';
import { AssignManagerDto } from '../dto/assign-manager.dto';

@Injectable()
export class ProjectsService {
  constructor(private readonly prisma: PrismaService) {}

  private assertAdmin(actor: AuthenticatedUser) {
    if (actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only an Admin can manage projects');
    }
  }

  private async getOrgScopedProject(actor: AuthenticatedUser, id: string) {
    const project = await this.prisma.project.findUnique({ where: { id } });

    if (!project || project.organizationId !== actor.organizationId) {
      throw new NotFoundException('Project not found');
    }

    return project;
  }

  async createProject(actor: AuthenticatedUser, dto: CreateProjectDto) {
    this.assertAdmin(actor);

    if (dto.name) {
      const existing = await this.prisma.project.findFirst({
        where: { organizationId: actor.organizationId, name: dto.name },
      });
      if (existing) {
        throw new ConflictException('A project with this name already exists in your organization');
      }
    }

    return this.prisma.project.create({
      data: {
        organizationId: actor.organizationId,
        name: dto.name,
        description: dto.description,
        location: dto.location,
        price: dto.price,
        plotSize: dto.plotSize,
        plotSizeUnit: dto.plotSizeUnit,
        activePlatforms: dto.activePlatforms ?? [],
        isActive: dto.isActive ?? true,
      },
    });
  }

  async findAll(actor: AuthenticatedUser) {
    this.assertAdmin(actor);

    return this.prisma.project.findMany({
      where: { organizationId: actor.organizationId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    return this.getOrgScopedProject(actor, id);
  }

  async updateProject(actor: AuthenticatedUser, id: string, dto: UpdateProjectDto) {
    this.assertAdmin(actor);
    await this.getOrgScopedProject(actor, id);

    if (dto.name) {
      const existing = await this.prisma.project.findFirst({
        where: { organizationId: actor.organizationId, name: dto.name, NOT: { id } },
      });
      if (existing) {
        throw new ConflictException('A project with this name already exists in your organization');
      }
    }

    return this.prisma.project.update({
      where: { id },
      data: {
        name: dto.name,
        description: dto.description,
        location: dto.location,
        price: dto.price,
        plotSize: dto.plotSize,
        plotSizeUnit: dto.plotSizeUnit,
        activePlatforms: dto.activePlatforms,
        isActive: dto.isActive,
      },
    });
  }

  async deleteProject(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    await this.getOrgScopedProject(actor, id);

    // Hard delete — ProjectManager rows cascade automatically (onDelete: Cascade in schema)
    await this.prisma.project.delete({ where: { id } });

    return { message: 'Project deleted successfully', id };
  }

  async assignManager(actor: AuthenticatedUser, projectId: string, dto: AssignManagerDto) {
    this.assertAdmin(actor);
    await this.getOrgScopedProject(actor, projectId);

    const manager = await this.prisma.user.findUnique({ where: { id: dto.managerId } });

    if (
      !manager ||
      manager.isDeleted ||
      manager.organizationId !== actor.organizationId ||
      manager.role !== UserRole.MANAGER
    ) {
      throw new NotFoundException('Manager not found in your organization');
    }

    const existingAssignment = await this.prisma.projectManager.findUnique({
      where: { projectId_managerId: { projectId, managerId: dto.managerId } },
    });
    if (existingAssignment) {
      throw new ConflictException('This manager is already assigned to this project');
    }

    return this.prisma.projectManager.create({
      data: {
        projectId,
        managerId: dto.managerId,
        assignedById: actor.userId,
      },
    });
  }

  async listManagers(actor: AuthenticatedUser, projectId: string) {
    this.assertAdmin(actor);
    await this.getOrgScopedProject(actor, projectId);

    return this.prisma.projectManager.findMany({
      where: { projectId },
      include: {
        manager: {
          select: { id: true, email: true, firstName: true, lastName: true, isActive: true },
        },
      },
    });
  }

  async unassignManager(actor: AuthenticatedUser, projectId: string, managerId: string) {
    this.assertAdmin(actor);
    await this.getOrgScopedProject(actor, projectId);

    const assignment = await this.prisma.projectManager.findUnique({
      where: { projectId_managerId: { projectId, managerId } },
    });
    if (!assignment) {
      throw new NotFoundException('This manager is not assigned to this project');
    }

    await this.prisma.projectManager.delete({
      where: { projectId_managerId: { projectId, managerId } },
    });

    return { message: 'Manager unassigned from project successfully', projectId, managerId };
  }
}
