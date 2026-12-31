import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { LeadImportAllocationMode, LeadSource, LeadStatus } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { LeadsService } from '../services/leads.service';
import { LeadImportService } from '../services/lead-import.service';
import { LeadSiteVisitsService } from '../services/lead-site-visits.service';
import { MAX_SITE_VISIT_PHOTO_BYTES } from '../services/site-visit-photo-storage.service';
import { CreateSiteVisitDto } from '../dto/create-site-visit.dto';
import { MAX_IMPORT_FILE_BYTES } from '../utils/lead-import.util';
import { contentDisposition } from '../../../common/utils/upload.util';
import { ImportLeadsDto } from '../dto/import-leads.dto';
import { LeadImportQueryDto } from '../dto/lead-import-query.dto';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { AssignLeadDto } from '../dto/assign-lead.dto';
import { UpdateLeadStatusDto } from '../dto/update-lead-status.dto';
import { UpdateLeadFollowUpDto } from '../dto/update-lead-followup.dto';
import { ShuffleLostLeadsDto } from '../dto/shuffle-lost-leads.dto';
import { DeleteLeadDto } from '../dto/delete-lead.dto';
import { BulkDeleteLeadsDto } from '../dto/bulk-delete-leads.dto';
import { BulkAssignLeadsDto } from '../dto/bulk-assign-leads.dto';
import { UpdateLeadDetailsDto } from '../dto/update-lead-details.dto';
import { AddLeadCollaboratorDto } from '../dto/add-lead-collaborator.dto';

// Maps each external portal source to the env var holding its shared webhook secret.
const PORTAL_SECRET_ENV_KEY: Partial<Record<LeadSource, string>> = {
  [LeadSource.NINETYNINE_ACRES]: 'NINETYNINE_ACRES_WEBHOOK_SECRET',
  [LeadSource.HOUSING_COM]: 'HOUSING_COM_WEBHOOK_SECRET',
  [LeadSource.NOBROKER]: 'NOBROKER_WEBHOOK_SECRET',
};

@ApiTags('leads')
@Controller('leads')
export class LeadsController {
  constructor(
    private readonly leadsService: LeadsService,
    private readonly leadImportService: LeadImportService,
    private readonly siteVisitsService: LeadSiteVisitsService,
    private readonly configService: ConfigService,
  ) {}

  @Post('import')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.import')
  @ApiBearerAuth('access-token')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_FILE_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        allocationMode: { type: 'string', enum: Object.values(LeadImportAllocationMode) },
        managerIds: { type: 'array', items: { type: 'string' } },
        customAllocations: { type: 'string', description: 'JSON array of { userId, count }' },
      },
    },
  })
  @ApiOperation({
    summary: 'Upload leads from an Excel (.xlsx) or CSV sheet (needs leads.import)',
    description:
      'The file is checked immediately and kept for download; its rows are then imported in the background. ' +
      '`allocationMode` says who gets the leads: everyone who receives leads, one after another — the whole ' +
      'organization for org-wide people, otherwise the uploader’s team (ALL_TEAMS); or the managers named in ' +
      '`managerIds` — each an equal share, kept to themselves (MANAGERS_ONLY) or spread across the people in their ' +
      'team who receive leads (MANAGERS_AND_TEAMS) — or the people in `customAllocations`, each with their own ' +
      'number of leads (CUSTOM). Poll GET /leads/imports/:id for progress and the per-row outcome.',
  })
  importLeads(
    @CurrentUser() actor: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: ImportLeadsDto,
  ) {
    return this.leadImportService.startImport(actor, file, dto);
  }

  @Post('import/preview')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.import')
  @ApiBearerAuth('access-token')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_FILE_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  @ApiOperation({
    summary: 'Count the leads in a sheet before uploading it (needs leads.import)',
    description:
      'Reads the sheet without saving anything and reports how many rows would become new leads, how many are ' +
      'already in the CRM (or repeat an earlier row) and how many can’t be read — what a custom split has to give out.',
  })
  previewImport(@CurrentUser() actor: AuthenticatedUser, @UploadedFile() file: Express.Multer.File | undefined) {
    return this.leadImportService.previewImport(actor, file);
  }

  @Get('import/template')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.import')
  @ApiBearerAuth('access-token')
  @Header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @Header('Content-Disposition', 'attachment; filename="lead-upload-template.xlsx"')
  @ApiOperation({ summary: 'Download the Excel template for uploading leads (needs leads.import)' })
  async importTemplate() {
    return new StreamableFile(await this.leadImportService.buildTemplate());
  }

  @Get('imports')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.import')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      'Uploaded lead sheets, newest first — who uploaded it, when, who it was shared with and its outcome. Org-wide ' +
      'people see every upload; others the ones they or their team uploaded (needs leads.import)',
  })
  listImports(@CurrentUser() actor: AuthenticatedUser, @Query() query: LeadImportQueryDto) {
    return this.leadImportService.listBatches(actor, query.page, query.pageSize);
  }

  @Get('imports/:id')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.import')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Progress and outcome of a lead upload — one the caller or their team uploaded, or any, when org-wide' })
  getImport(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.leadImportService.getBatch(actor, id);
  }

  @Get('imports/:id/file')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.export')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Download an uploaded lead sheet exactly as it was uploaded (needs leads.export)' })
  async downloadImportFile(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.leadImportService.openFile(actor, id);
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      length: file.size,
      disposition: contentDisposition('attachment', file.fileName),
    });
  }

  @Delete('imports/:id/leads')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.delete')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Permanently delete every lead that came from one uploaded Excel sheet (needs leads.delete)',
    description:
      'Org-wide people delete all of the sheet’s leads; anyone else the ones held in their own team. The upload ' +
      'stays in the upload history. The body must carry `confirmation: "delete"`.',
  })
  removeImportLeads(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() _dto: DeleteLeadDto) {
    return this.leadsService.removeImportBatchLeads(actor, id);
  }

  @Post('manual')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Manually create a lead (e.g. a walk-in)',
    description:
      'Anyone may keep a lead they add. Handing it to someone else (`assignedToId`) needs leads.reassign and stays ' +
      'inside the caller’s team (anyone, for org-wide people); without it the lead goes into the rotation.',
  })
  createManual(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreateLeadManualDto) {
    return this.leadsService.createManual(actor, dto);
  }

  @Post('portal-ingest')
  @ApiHeader({
    name: 'x-webhook-secret',
    description: 'Shared secret configured per-portal, verified against server-side environment config',
  })
  @ApiOperation({
    summary: 'Server-to-server ingestion endpoint for external portal webhooks (99acres, Housing.com, NoBroker)',
    description:
      'Not protected by user JWT auth since it is called directly by external systems. ' +
      'Instead, the caller must present the correct x-webhook-secret header for the given `source`. ' +
      'Secrets are configured via NINETYNINE_ACRES_WEBHOOK_SECRET / HOUSING_COM_WEBHOOK_SECRET / NOBROKER_WEBHOOK_SECRET env vars.',
  })
  async portalIngest(@Headers('x-webhook-secret') providedSecret: string, @Body() dto: PortalIngestDto) {
    const envKey = PORTAL_SECRET_ENV_KEY[dto.source];
    const expectedSecret = envKey ? this.configService.get<string>(envKey) : undefined;

    if (!expectedSecret || providedSecret !== expectedSecret) {
      throw new ForbiddenException('Invalid or missing webhook secret for this portal source');
    }

    // In a full multi-tenant deployment this would resolve organizationId
    // from a per-organization API key/credential record rather than a
    // single shared secret; PlatformCredential models that mapping.
    const credential = await this.resolveOrganizationForSource(dto.source, providedSecret);

    return this.leadsService.ingestFromPortal(credential.organizationId, dto);
  }

  private async resolveOrganizationForSource(
    source: LeadSource,
    _secret: string,
  ): Promise<{ organizationId: string }> {
    // Simplified single-tenant resolution for this scaffold: falls back to
    // the DEFAULT_INGESTION_ORG_ID env var, or the first organization found.
    // Replace with a PlatformCredential-backed lookup for full multi-tenant
    // webhook routing (matching apiKey -> organizationId).
    const orgId = this.configService.get<string>('DEFAULT_INGESTION_ORG_ID');
    if (orgId) {
      return { organizationId: orgId };
    }
    throw new ForbiddenException(
      'No organization could be resolved for this webhook. Configure DEFAULT_INGESTION_ORG_ID or a PlatformCredential mapping.',
    );
  }

  @Patch(':id/assign')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.reassign')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Manually (re)assign a lead to someone (needs leads.reassign)',
    description:
      'Org-wide people can move any lead to any active user in the org. Everyone else can move the leads held in ' +
      'their team (at any depth) to themselves or someone in their team.',
  })
  assign(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: AssignLeadDto) {
    return this.leadsService.assign(actor, id, dto.assignedToId);
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: "Change a lead's status (whoever can work on the lead: its assignee, their seniors, org-wide people and its collaborators)",
    description:
      'Moving to CONVERTED fixes the credit for the sale: convertedById (the assignee), their region and segment, ' +
      'and convertedChainIds (the assignee and every senior above them). Moving away from CONVERTED clears them.',
  })
  updateStatus(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: UpdateLeadStatusDto) {
    return this.leadsService.updateStatus(actor, id, dto);
  }

  @Post(':id/site-visits')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SITE_VISIT_PHOTO_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'projectId', 'clientName', 'visitedAt', 'clientBy', 'visitBy'],
      properties: {
        file: { type: 'string', format: 'binary' },
        projectId: { type: 'string' },
        clientName: { type: 'string' },
        visitedAt: { type: 'string', format: 'date-time' },
        clientBy: { type: 'string' },
        visitBy: { type: 'string' },
      },
    },
  })
  @ApiOperation({
    summary: 'Record a site visit that took place, with one photo — moves the lead to In Progress → Site visit done',
    description:
      'Same people as a status change: whoever can work on the lead. Also sets the lead\'s ' +
      'site visit date to the visit time and its visit status to Done. Photo: JPG, PNG or WEBP, up to 15 MB.',
  })
  createSiteVisit(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CreateSiteVisitDto,
    @UploadedFile() photo: Express.Multer.File | undefined,
  ) {
    return this.siteVisitsService.create(actor, id, dto, photo);
  }

  @Get(':id/site-visits')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "A lead's recorded site visits, latest first (anyone who can open the lead)" })
  listSiteVisits(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.siteVisitsService.list(actor, id);
  }

  @Get(':id/site-visits/:visitId/photo')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "A site visit's photo (anyone who can open the lead)" })
  async siteVisitPhoto(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Param('visitId') visitId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.siteVisitsService.openPhoto(actor, id, visitId);
    // A visit's photo never changes, so the browser may keep it for a while.
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      length: file.size,
      disposition: contentDisposition('inline', file.fileName),
    });
  }

  @Patch(':id/follow-up')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "Update a lead's follow-up tracking details (whoever can work on the lead)" })
  updateFollowUp(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: UpdateLeadFollowUpDto) {
    return this.leadsService.updateFollowUp(actor, id, dto);
  }

  @Post('lost/shuffle')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.reassign')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      'Manually shuffle lost leads to different team members (never back to whoever lost them) — omit leadIds to shuffle every lost lead in scope (needs leads.reassign)',
  })
  shuffleLostLeads(@CurrentUser() actor: AuthenticatedUser, @Body() dto: ShuffleLostLeadsDto) {
    return this.leadsService.shuffleLostLeads(actor, dto.leadIds);
  }

  @Post('bulk-assign')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.reassign')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Assign several leads to one person at once (needs leads.reassign)',
    description:
      'Same rules as PATCH /leads/:id/assign, checked per lead — any lead that can’t be moved is skipped and listed ' +
      'in `skipped` with the reason. Org-wide people can move leads to anyone in the org; everyone else to ' +
      'themselves or someone in their team.',
  })
  bulkAssign(@CurrentUser() actor: AuthenticatedUser, @Body() dto: BulkAssignLeadsDto) {
    return this.leadsService.assignMany(actor, dto.leadIds, dto.assignedToId);
  }

  @Post('bulk-delete')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Permanently delete several leads at once (needs leads.delete)',
    description:
      'Same rules as DELETE /leads/:id — org-wide people any lead, anyone else the leads held in their team; ' +
      'others are skipped. The body must carry `confirmation: "delete"`.',
  })
  @RequirePermission('leads.delete')
  bulkDelete(@CurrentUser() actor: AuthenticatedUser, @Body() dto: BulkDeleteLeadsDto) {
    return this.leadsService.removeMany(actor, dto.leadIds);
  }

  @Get('team-performance')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('reports.view')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      'Per-person lead volume, visit/booking activity, conversion rates, credited conversions and collaborations — for ' +
      'the caller’s team, or the whole org when org-wide (needs reports.view)',
  })
  getTeamPerformance(@CurrentUser() actor: AuthenticatedUser) {
    return this.leadsService.getTeamPerformance(actor);
  }

  // Declared before `GET :id` so "unseen-count" isn't captured as a lead id.
  @Get('unseen-count')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Count leads that arrived since the caller last opened the Leads list (for the "new leads" nav dot)',
  })
  countUnseen(@CurrentUser() actor: AuthenticatedUser) {
    return this.leadsService.countUnseen(actor);
  }

  @Patch('seen')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Mark the Leads list as seen by the caller (clears the "new leads" nav dot)' })
  markSeen(@CurrentUser() actor: AuthenticatedUser) {
    return this.leadsService.markSeen(actor);
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'List the leads the caller works on: their team’s and the ones they collaborate on (every lead, when org-wide)',
  })
  @ApiQuery({
    name: 'include',
    required: false,
    enum: ['shared'],
    description:
      "'shared' also returns, marked viewOnly, leads that list a project you are on the team of as an extra project of interest",
  })
  findAll(
    @CurrentUser() actor: AuthenticatedUser,
    @Query('status') status?: LeadStatus,
    @Query('include') include?: string,
  ) {
    return this.leadsService.findAll(actor, status, include === 'shared');
  }

  // Declared before `GET :id` so "handed-over" isn't taken for a lead id.
  @Get('handed-over')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      'Assigned by me: leads you handed to someone else (view-only unless still in your team), with their current owner and latest activity',
  })
  findHandedOver(@CurrentUser() actor: AuthenticatedUser) {
    return this.leadsService.findHandedOver(actor);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Fetch a single lead with its full activity log',
    description:
      'Also returns `collaborators` (as GET /leads/:id/collaborators), `assignedTo.designation` ({ code, name } or ' +
      'null), `viewOnly` (collaborators count as having full access) and `canRequestTakeover` (whether the caller ' +
      'can ask to take this lead over — see POST /approvals/lead-takeover).',
  })
  findOne(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.leadsService.findOne(actor, id);
  }

  @Get(':id/collaborators')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: "A lead's collaborators, first added first (anyone who can open the lead)",
    description: 'Each: { userId, name, designationName, note, addedBy: { id, name }, createdAt }.',
  })
  listCollaborators(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.leadsService.listCollaborators(actor, id);
  }

  @Post(':id/collaborators')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Add someone to work on a lead alongside its assignee',
    description:
      'For whoever can work on the lead. Any active member of the organization other than the assignee can be ' +
      'added; they can then see and work on the lead, but the sale stays credited to the assignee. They are ' +
      'notified and the lead’s timeline notes it. Returns the lead’s collaborators.',
  })
  addCollaborator(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: AddLeadCollaboratorDto) {
    return this.leadsService.addCollaborator(actor, id, dto.userId, dto.note);
  }

  @Delete(':id/collaborators/:userId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: "Take someone off a lead's collaborators (whoever can work on the lead) — returns the remaining collaborators",
  })
  removeCollaborator(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Param('userId') userId: string) {
    return this.leadsService.removeCollaborator(actor, id, userId);
  }

  // Declared after `PATCH seen` so "seen" isn't captured as a lead id.
  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: "Edit a lead's details — name, numbers, email, project, interest, budget, referral",
    description:
      'Whoever can work on the lead: its assignee, their seniors, org-wide people and its collaborators. ' +
      'The org-wide people and the assignee\'s seniors are notified of exactly what changed.',
  })
  updateDetails(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: UpdateLeadDetailsDto) {
    return this.leadsService.updateDetails(actor, id, dto);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @RequirePermission('leads.delete')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Permanently delete a lead (needs leads.delete)',
    description:
      'Org-wide people can delete any lead, whatever its status or assignee; anyone else the leads held in their ' +
      'own team. The org-wide people and the assignee\'s seniors are notified with a snapshot of the deleted lead. ' +
      'The body must carry `confirmation: "delete"` — the typed confirmation from the second dialog step.',
  })
  remove(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() _dto: DeleteLeadDto) {
    return this.leadsService.remove(actor, id);
  }
}
