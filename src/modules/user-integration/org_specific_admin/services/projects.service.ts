import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PlotSizeMode, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { hasPermission, isInActorTeam } from '../../../../common/access/access.util';
import { uploadedFileName } from '../../../../common/utils/upload.util';
import { toTitleCase } from '../../../../common/utils/text.util';
import { CreateProjectDto } from '../dto/create-project.dto';
import { UpdateProjectDto } from '../dto/update-project.dto';
import { ProjectFieldsDto } from '../dto/project-fields.dto';
import { AssignManagerDto } from '../dto/assign-manager.dto';
import { ProjectPricingValues, resolvePricing } from '../utils/project-pricing.util';
import { BrochureStorageService, MAX_BROCHURE_BYTES } from './brochure-storage.service';

const PROJECT_INCLUDE = {
  plotSizes: { orderBy: { sortOrder: 'asc' } },
} satisfies Prisma.ProjectInclude;

type ProjectWithPlotSizes = Prisma.ProjectGetPayload<{ include: typeof PROJECT_INCLUDE }>;

function decimalToNumber(value: Prisma.Decimal | null | undefined): number | null {
  return value == null ? null : value.toNumber();
}

/** undefined = field not sent, keep the current value; null = clear it. */
function pick<T>(incoming: T | null | undefined, current: T | null | undefined): T | null {
  return incoming !== undefined ? incoming : (current ?? null);
}

function toDate(value: string | null | undefined): Date | null | undefined {
  return value == null ? value : new Date(value);
}

const NO_BROCHURE = {
  brochureStorageKey: null,
  brochureToken: null,
  brochureFileName: null,
  brochureMimeType: null,
  brochureSizeBytes: null,
  brochureUploadedAt: null,
} satisfies Prisma.ProjectUpdateInput;

@Injectable()
export class ProjectsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly brochureStorage: BrochureStorageService,
  ) {}

  /** Project writes and project teams: `projects.manage` (MD, Directors, system admins). */
  private assertAdmin(actor: AuthenticatedUser) {
    if (actor.access ? !hasPermission(actor, 'projects.manage') : actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Your designation does not allow you to manage projects');
    }
  }

  /** Seeing a project's team: anyone who manages projects or has a team. */
  private assertCanViewTeam(actor: AuthenticatedUser) {
    if (actor.access) {
      if (!hasPermission(actor, 'projects.manage') && !hasPermission(actor, 'team.view')) {
        throw new ForbiddenException("You don't have access to project teams");
      }
      return;
    }
    this.assertAdmin(actor);
  }

  private async getOrgScopedProject(actor: AuthenticatedUser, id: string) {
    const project = await this.prisma.project.findUnique({ where: { id }, include: PROJECT_INCLUDE });

    if (!project || project.organizationId !== actor.organizationId) {
      throw new NotFoundException('Project not found');
    }

    return project;
  }

  /**
   * Applies the request's rate-list fields over the project's current values,
   * then normalizes, calculates the budget and validates the result as a whole
   * — so a partial update can't leave e.g. min > max behind.
   */
  private resolvePricing(dto: ProjectFieldsDto, current?: ProjectWithPlotSizes) {
    const sentBudget = dto.budgetMin != null || dto.budgetMax != null;
    const merged: ProjectPricingValues = {
      basicRateMin: pick(dto.basicRateMin, decimalToNumber(current?.basicRateMin)),
      basicRateMax: pick(dto.basicRateMax, decimalToNumber(current?.basicRateMax)),
      emChargesStatus: pick(dto.emChargesStatus, current?.emChargesStatus),
      emCharges: pick(dto.emCharges, decimalToNumber(current?.emCharges)),
      emChargesNote: pick(dto.emChargesNote === '' ? null : dto.emChargesNote, current?.emChargesNote),
      plcMinPercent: pick(dto.plcMinPercent, decimalToNumber(current?.plcMinPercent)),
      plcMaxPercent: pick(dto.plcMaxPercent, decimalToNumber(current?.plcMaxPercent)),
      plcNa: dto.plcNa ?? current?.plcNa ?? false,
      guidelineRate: pick(dto.guidelineRate, decimalToNumber(current?.guidelineRate)),
      guidelineRateApprox: dto.guidelineRateApprox ?? current?.guidelineRateApprox ?? false,
      guidelineRateNa: dto.guidelineRateNa ?? current?.guidelineRateNa ?? false,
      plotSizeMode: dto.plotSizeMode ?? current?.plotSizeMode ?? PlotSizeMode.LIST,
      plotSizes: (dto.plotSizes ?? current?.plotSizes ?? []).map((s) => ({
        areaSqft: s.areaSqft,
        widthFt: s.widthFt ?? null,
        lengthFt: s.lengthFt ?? null,
      })),
      plotAreaMin: pick(dto.plotAreaMin, current?.plotAreaMin),
      plotAreaMax: pick(dto.plotAreaMax, current?.plotAreaMax),
      // Sending a budget without saying otherwise means "use this budget".
      budgetIsManual: dto.budgetIsManual ?? (sentBudget || (current?.budgetIsManual ?? false)),
      budgetMin: pick(dto.budgetMin, decimalToNumber(current?.budgetMin)),
      budgetMax: pick(dto.budgetMax, decimalToNumber(current?.budgetMax)),
    };

    const touchesPlotSizes =
      !current ||
      [dto.plotSizeMode, dto.plotSizes, dto.plotAreaMin, dto.plotAreaMax].some((v) => v !== undefined);

    const { values, errors } = resolvePricing(merged, { requirePlotSizes: touchesPlotSizes });
    if (errors.length > 0) {
      throw new BadRequestException(errors);
    }

    const { plotSizes, ...columns } = values;
    const plotSizeRows = plotSizes.map((s, sortOrder) => ({ ...s, sortOrder }));
    return { columns, plotSizeRows, touchesPlotSizes };
  }

  /** Non-pricing fields; undefined leaves a column unchanged on update. */
  private basicFields(dto: ProjectFieldsDto) {
    return {
      landmark: dto.landmark,
      propertyType: dto.propertyType,
      paymentTerms: dto.paymentTerms,
      remarks: dto.remarks,
      sourceAgentName: dto.sourceAgentName,
      rateListDate: toDate(dto.rateListDate),
      description: dto.description,
      activePlatforms: dto.activePlatforms,
      whatsappKeywords: dto.whatsappKeywords,
      isActive: dto.isActive,
    };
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

    const { columns, plotSizeRows } = this.resolvePricing(dto);

    return this.prisma.project.create({
      data: {
        ...this.basicFields(dto),
        ...columns,
        organizationId: actor.organizationId,
        name: dto.name,
        zone: dto.zone,
        // Saved as capitalised words, so the leads' location filter groups one place once.
        location: dto.location === undefined ? undefined : toTitleCase(dto.location),
        activePlatforms: dto.activePlatforms ?? [],
        isActive: dto.isActive ?? true,
        plotSizes: { create: plotSizeRows },
      },
      include: PROJECT_INCLUDE,
    });
  }

  /** Everyone in the organization can look projects up (to brief and share with customers); only Admins change them. */
  async findAll(actor: AuthenticatedUser) {
    return this.prisma.project.findMany({
      where: { organizationId: actor.organizationId },
      include: PROJECT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(actor: AuthenticatedUser, id: string) {
    return this.getOrgScopedProject(actor, id);
  }

  async updateProject(actor: AuthenticatedUser, id: string, dto: UpdateProjectDto) {
    this.assertAdmin(actor);
    const current = await this.getOrgScopedProject(actor, id);

    if (dto.name) {
      const existing = await this.prisma.project.findFirst({
        where: { organizationId: actor.organizationId, name: dto.name, NOT: { id } },
      });
      if (existing) {
        throw new ConflictException('A project with this name already exists in your organization');
      }
    }

    const { columns, plotSizeRows, touchesPlotSizes } = this.resolvePricing(dto, current);

    return this.prisma.project.update({
      where: { id },
      data: {
        ...this.basicFields(dto),
        ...columns,
        name: dto.name,
        zone: dto.zone,
        // Saved as capitalised words, so the leads' location filter groups one place once.
        location: dto.location === undefined ? undefined : toTitleCase(dto.location),
        // The request's plot sizes replace the old ones wholesale (one nested
        // write, so it's atomic with the rest of the update).
        plotSizes: touchesPlotSizes ? { deleteMany: {}, create: plotSizeRows } : undefined,
      },
      include: PROJECT_INCLUDE,
    });
  }

  async deleteProject(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    const project = await this.getOrgScopedProject(actor, id);

    // Hard delete — ProjectManager rows cascade automatically (onDelete: Cascade in schema)
    await this.prisma.project.delete({ where: { id } });
    if (project.brochureStorageKey) {
      await this.brochureStorage.delete(project.brochureStorageKey);
    }

    return { message: 'Project deleted successfully', id };
  }

  /**
   * Startup check: projects whose brochure file isn't on this server's disk.
   * All of them missing at once usually means the uploads folder isn't
   * persistent (e.g. no Docker volume) and was wiped by a redeploy. Never
   * blocks startup.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const withBrochure = await this.prisma.project.findMany({
        where: { brochureStorageKey: { not: null } },
        select: { id: true, name: true, brochureStorageKey: true },
      });
      const missing: string[] = [];
      for (const p of withBrochure) {
        if (!(await this.brochureStorage.exists(p.brochureStorageKey!))) missing.push(`"${p.name}" (${p.id})`);
      }
      const where = this.brochureStorage.directory;
      if (missing.length === 0) {
        this.logger.log(`Brochures: ${withBrochure.length} on file in ${where}`);
      } else {
        this.logger.warn(
          `Brochures: ${missing.length} of ${withBrochure.length} files missing from ${where} — their public links return 404 until re-uploaded: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}`,
        );
      }
    } catch (error) {
      this.logger.warn(`Brochure startup check skipped: ${(error as Error).message}`);
    }
  }

  /**
   * Adds or replaces the project's brochure. A replacement keeps the public
   * token, so brochure links already sent to customers show the new file.
   */
  async uploadBrochure(actor: AuthenticatedUser, id: string, file: Express.Multer.File | undefined) {
    this.assertAdmin(actor);
    if (!file) {
      throw new BadRequestException('Choose a brochure file to upload');
    }
    if (file.size > MAX_BROCHURE_BYTES) {
      throw new BadRequestException('The brochure must be 50 MB or smaller');
    }
    const type = this.brochureStorage.detectType(file.buffer);
    if (!type) {
      throw new BadRequestException('The brochure must be a PDF, JPG, PNG or WEBP file');
    }

    const project = await this.getOrgScopedProject(actor, id);
    const storageKey = await this.brochureStorage.save(file.buffer, type);

    let updated: ProjectWithPlotSizes;
    try {
      updated = await this.prisma.project.update({
        where: { id },
        data: {
          brochureStorageKey: storageKey,
          brochureToken: project.brochureToken ?? randomUUID(),
          brochureFileName: uploadedFileName(file),
          brochureMimeType: type.mimeType,
          brochureSizeBytes: file.size,
          brochureUploadedAt: new Date(),
        },
        include: PROJECT_INCLUDE,
      });
    } catch (error) {
      await this.brochureStorage.delete(storageKey);
      throw error;
    }

    if (project.brochureStorageKey) {
      await this.brochureStorage.delete(project.brochureStorageKey);
    }
    return updated;
  }

  /** Removes the brochure; links already sent to customers stop working. */
  async removeBrochure(actor: AuthenticatedUser, id: string) {
    this.assertAdmin(actor);
    const project = await this.getOrgScopedProject(actor, id);
    if (!project.brochureStorageKey) {
      throw new NotFoundException('This project has no brochure');
    }

    const updated = await this.prisma.project.update({ where: { id }, data: NO_BROCHURE, include: PROJECT_INCLUDE });
    await this.brochureStorage.delete(project.brochureStorageKey);
    return updated;
  }

  /**
   * The brochure behind a public link, for customers who received it — no
   * login involved. Every way it can fail gets the same public 404; the
   * server log says which one it was.
   */
  async openPublicBrochure(token: string) {
    const unavailable = (reason: string) => {
      this.logger.warn(`Public brochure ${token} not served: ${reason}`);
      return new NotFoundException('This brochure is no longer available');
    };

    const project = await this.prisma.project.findUnique({
      where: { brochureToken: token },
      select: { id: true, name: true, brochureStorageKey: true, brochureFileName: true, brochureMimeType: true },
    });
    if (!project) {
      throw unavailable(
        'no project in this database has that token (brochure removed, project deleted, or the link was issued by a different server/database)',
      );
    }
    const label = `project "${project.name}" (${project.id})`;
    if (!project.brochureStorageKey) {
      throw unavailable(`${label} has the token but no brochure file recorded`);
    }
    const file = await this.brochureStorage.open(project.brochureStorageKey);
    if ('missing' in file) {
      throw unavailable(`${label}'s brochure file is gone — ${file.missing}. Is UPLOADS_DIR on persistent storage?`);
    }

    return {
      ...file,
      mimeType: project.brochureMimeType ?? 'application/octet-stream',
      fileName: project.brochureFileName ?? 'brochure',
    };
  }

  async assignManager(actor: AuthenticatedUser, projectId: string, dto: AssignManagerDto) {
    this.assertAdmin(actor);
    await this.getOrgScopedProject(actor, projectId);

    const manager = await this.prisma.user.findUnique({ where: { id: dto.managerId } });

    if (
      !manager ||
      manager.isDeleted ||
      manager.organizationId !== actor.organizationId ||
      manager.role !== UserRole.MANAGER ||
      // A Director assigns people from their own part of the tree; the MD / a system admin anyone.
      !isInActorTeam(actor, manager.id)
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
    this.assertCanViewTeam(actor);
    await this.getOrgScopedProject(actor, projectId);

    // project_managers also holds team members a Manager has categorized
    // under the project; only actual Managers belong in this list (and in
    // the project's lead rotation).
    return this.prisma.projectManager.findMany({
      where: { projectId, manager: { role: UserRole.MANAGER, isDeleted: false } },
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
