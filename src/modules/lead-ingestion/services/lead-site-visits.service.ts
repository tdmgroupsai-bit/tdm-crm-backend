import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { LeadActivityType, LeadProgressStage, LeadStatus, TaskType, VisitStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadReadableWhere } from '../../../common/utils/lead-scope.util';
import { formatBusinessDateTime } from '../../../common/utils/business-date.util';
import { uploadedFileName } from '../../../common/utils/upload.util';
import { CreateSiteVisitDto } from '../dto/create-site-visit.dto';
import { canChangeLeadStatus } from './leads.service';
import { CLEARED_CONVERSION } from '../utils/lead-conversion.util';
import { SiteVisitPhotoStorageService } from './site-visit-photo-storage.service';
import { LeadAutoTasksService } from './lead-auto-tasks.service';

/** A visit time this far ahead of now is a typo, not a visit that happened. */
const FUTURE_TOLERANCE_MS = 60 * 60 * 1000;

/** Everything about a visit except where its photo is stored. */
const VISIT_SELECT = {
  id: true,
  leadId: true,
  projectId: true,
  projectName: true,
  clientName: true,
  visitedAt: true,
  clientBy: true,
  visitBy: true,
  photoFileName: true,
  photoMimeType: true,
  photoSizeBytes: true,
  createdAt: true,
  createdBy: { select: { id: true, firstName: true, lastName: true } },
} as const;

/**
 * Site visits that took place. Recording one is what moves a lead to
 * In Progress → "Site visit done": the visit, its photo, the status and the
 * lead's follow-up fields (visit date, visit status Done) are saved together.
 */
@Injectable()
export class LeadSiteVisitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly photos: SiteVisitPhotoStorageService,
    private readonly autoTasks: LeadAutoTasksService,
  ) {}

  async create(actor: AuthenticatedUser, leadId: string, dto: CreateSiteVisitDto, file: Express.Multer.File | undefined) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Add a photo from the site visit');
    }
    const type = this.photos.detectType(file.buffer);
    if (!type) {
      throw new BadRequestException('The photo must be a JPG, PNG or WEBP image');
    }

    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, organizationId: actor.organizationId },
      include: { assignedTo: { select: { managerId: true } }, collaborators: { select: { userId: true } } },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }
    if (!canChangeLeadStatus(actor, lead)) {
      throw new ForbiddenException("You do not have permission to change this lead's status");
    }

    const project = await this.prisma.project.findFirst({
      where: { id: dto.projectId, organizationId: actor.organizationId },
      select: { id: true, name: true },
    });
    if (!project) {
      throw new BadRequestException('Choose one of your projects');
    }

    const visitedAt = new Date(dto.visitedAt);
    if (visitedAt.getTime() > Date.now() + FUTURE_TOLERANCE_MS) {
      throw new BadRequestException('The visit date and time can’t be in the future');
    }

    const previousStatus = lead.status;
    const isSameStatus = previousStatus === LeadStatus.IN_PROGRESS;
    const stageNote = ` (stage: ${LeadProgressStage.SITE_VISIT_DONE} — ${project.name}, ${formatBusinessDateTime(visitedAt)})`;

    const storageKey = await this.photos.save(file.buffer, type);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const visit = await tx.leadSiteVisit.create({
          data: {
            organizationId: actor.organizationId,
            leadId: lead.id,
            projectId: project.id,
            projectName: project.name,
            clientName: dto.clientName,
            visitedAt,
            clientBy: dto.clientBy,
            visitBy: dto.visitBy,
            photoStorageKey: storageKey,
            photoFileName: uploadedFileName(file),
            photoMimeType: type.mimeType,
            photoSizeBytes: file.size,
            createdById: actor.userId,
          },
          select: VISIT_SELECT,
        });

        await tx.lead.update({
          where: { id: lead.id },
          data: {
            status: LeadStatus.IN_PROGRESS,
            progressStage: LeadProgressStage.SITE_VISIT_DONE,
            progressStageNote: null,
            siteVisitDate: visitedAt,
            visitStatus: VisitStatus.DONE,
            // As in a status change: leaving Converted takes the sale out of
            // its month and off everyone's credit.
            ...(isSameStatus ? {} : CLEARED_CONVERSION),
          },
        });

        // The visit happened: its To-Do task is done.
        await this.autoTasks.complete(lead.id, TaskType.SITE_VISIT, tx);

        await tx.leadActivityLog.create({
          data: {
            leadId: lead.id,
            type: LeadActivityType.STATUS_UPDATED,
            description: isSameStatus
              ? `Progress stage updated${stageNote} by ${actor.email}`
              : `Status changed from ${previousStatus} to ${LeadStatus.IN_PROGRESS}${stageNote} by ${actor.email}`,
            performedById: actor.userId,
            metadata: {
              previousStatus,
              newStatus: LeadStatus.IN_PROGRESS,
              progressStage: LeadProgressStage.SITE_VISIT_DONE,
              progressStageNote: null,
              siteVisitId: visit.id,
            },
          },
        });

        return visit;
      });
    } catch (error) {
      await this.photos.delete(storageKey);
      throw error;
    }
  }

  /** The lead's visits, latest first — for anyone who can open the lead. */
  async list(actor: AuthenticatedUser, leadId: string) {
    await this.assertCanView(actor, leadId);
    return this.prisma.leadSiteVisit.findMany({
      where: { leadId, organizationId: actor.organizationId },
      select: VISIT_SELECT,
      orderBy: { visitedAt: 'desc' },
    });
  }

  async openPhoto(actor: AuthenticatedUser, leadId: string, visitId: string) {
    await this.assertCanView(actor, leadId);
    const visit = await this.prisma.leadSiteVisit.findFirst({
      where: { id: visitId, leadId, organizationId: actor.organizationId },
      select: { photoStorageKey: true, photoFileName: true, photoMimeType: true },
    });
    const file = visit ? await this.photos.open(visit.photoStorageKey) : null;
    if (!visit || !file) {
      throw new NotFoundException('Photo not found');
    }
    return { ...file, fileName: visit.photoFileName, mimeType: visit.photoMimeType };
  }

  /** Same scope as opening the lead itself (view-only access included). */
  private async assertCanView(actor: AuthenticatedUser, leadId: string): Promise<void> {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, organizationId: actor.organizationId, ...leadReadableWhere(actor) },
      select: { id: true },
    });
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }
  }
}
