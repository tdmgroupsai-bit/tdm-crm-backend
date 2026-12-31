import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { extname } from 'path';
import { Readable } from 'stream';
import { Workbook, Worksheet } from 'exceljs';
import {
  LeadActivityType,
  LeadImportAllocationMode,
  LeadImportStatus,
  LeadIntakeChannel,
  LeadSource,
  LeadStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { uploadedFileName } from '../../../common/utils/upload.util';
import { INDIVIDUAL_CONTRIBUTOR_ROLES } from '../../../common/utils/lead-scope.util';
import { isOrgWide } from '../../../common/access/access.util';
import { actorTeamUserWhere, actorTitle, isTeamMember } from '../utils/lead-team.util';
import { LeadAllocationService, QuotaSplitter, UploadQuota, UploadSplitter } from './lead-allocation.service';
import { LeadImportStorageService, SHEET_MIME_TYPES } from './lead-import-storage.service';
import { alternatePhoneFields, formatSourceLabel, normalizePhones } from './lead-dedup.service';
import { BulkAllocationRow, LeadNotificationsService } from './lead-notifications.service';
import {
  CellInput,
  cellInput,
  cellText,
  DEFAULT_IMPORT_SOURCE,
  HEADER_SEARCH_ROWS,
  HeaderMapping,
  IMPORT_COLUMNS,
  ImportField,
  mapHeaderRow,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_ROWS,
  parseAmount,
  parseBookingStatus,
  parseBudget,
  parseDate,
  parseEmail,
  parsePhones,
  parsePlotSize,
  parseProbability,
  parsePurpose,
  parseSource,
  parseTemperature,
  parseVisitStatus,
  toRawValue,
} from '../utils/lead-import.util';

/** One row's outcome worth telling the uploader about. */
export interface ImportIssue {
  row: number;
  /** error: not imported · duplicate: already in the CRM, skipped (older uploads only) · warning: imported, but a value was left blank */
  level: 'error' | 'duplicate' | 'warning';
  message: string;
}

interface SheetRow {
  /** The row number as Excel shows it. */
  rowNumber: number;
  values: Partial<Record<ImportField, CellInput>>;
  /** Every filled cell by its header, kept as the lead's rawPayload. */
  raw: Record<string, string | number | boolean | null>;
}

interface ParsedSheet {
  rows: SheetRow[];
  ignoredColumns: string[];
}

type LeadFields = Omit<Prisma.LeadUncheckedCreateInput, 'organizationId' | 'alternatePhones'> & { alternatePhones: string[] };

// Per kind (skipped rows / warnings) — keeps the batch row a sensible size; its counts stay exact regardless.
const MAX_STORED_ISSUES = 500;
// How often the progress numbers are written back while importing.
const PROGRESS_FLUSH_MS = 750;
const MAX_TEXT_LENGTH = 2000;

const BATCH_INCLUDE = {
  uploadedBy: { select: { id: true, firstName: true, lastName: true, role: true } },
  collaborators: { select: { manager: { select: { id: true, firstName: true, lastName: true } } } },
  _count: { select: { leads: true } },
} satisfies Prisma.LeadImportBatchInclude;

type BatchWithRelations = Prisma.LeadImportBatchGetPayload<{ include: typeof BATCH_INCLUDE }>;

/**
 * The batch as the API returns it: collaborators flattened to the Managers
 * themselves, the stored file's disk key swapped for a `hasFile` flag, and
 * `leadCount` — how many of its leads are still in the CRM (some may have
 * been deleted since).
 */
function toBatchResponse({ collaborators, fileStorageKey, _count, ...batch }: BatchWithRelations) {
  return {
    ...batch,
    hasFile: !!fileStorageKey,
    leadCount: _count.leads,
    collaborators: collaborators.map((c) => c.manager),
  };
}

/**
 * Which uploads the actor can see: every one in the org for org-wide
 * people, otherwise those uploaded by them or someone in their team.
 */
function uploadsWhere(actor: AuthenticatedUser): Prisma.LeadImportBatchWhereInput {
  return isOrgWide(actor) ? {} : { uploadedBy: actorTeamUserWhere(actor) };
}

/** Who the uploader wants the sheet's leads to go to, as the upload form sends it. */
export interface ImportAllocationRequest {
  allocationMode?: LeadImportAllocationMode;
  managerIds?: string[];
  /** CUSTOM only: a JSON array of `{ userId, count }` — how many of the sheet's leads each person gets. */
  customAllocations?: string;
  /** Older clients: the other Managers a Manager shares the sheet with, on top of themselves. */
  collaboratorIds?: string[];
}

const NOBODY_AVAILABLE: Record<LeadImportAllocationMode, string> = {
  ALL_TEAMS: 'nobody who receives leads was available',
  MANAGERS_AND_TEAMS: 'nobody in the picked managers’ teams was available',
  MANAGERS_ONLY: 'none of the picked managers was available',
  CUSTOM: 'everyone already had the number of leads they were given',
};

const MAX_CUSTOM_RECIPIENTS = 200;

/**
 * "Upload leads from Excel", for anyone whose designation can import leads:
 * the file is read and checked up front (a bad file is rejected before
 * anything is saved) and kept on disk for download later (by those who can
 * export), then its rows are imported in the background — each one marked as
 * provided by the uploader — while the uploader's screen polls the batch for
 * progress.
 *
 * Unlike the other ways leads come in, a sheet is not checked for numbers
 * already in the CRM (or repeated within the sheet): every readable row
 * becomes a lead. `duplicateCount` stays on the batch and the preview, always
 * 0 for new uploads, so older uploads and clients still read the same.
 *
 * The uploader chooses who gets the leads: everyone who receives leads (the
 * whole organization for org-wide people, otherwise the uploader's own
 * team), one after another; specific managers — each of whom gets an equal
 * share, kept to themselves or spread across the people in their team who
 * receive leads; or a custom split, naming people and how many leads each
 * gets (the sheet is counted first — see previewImport — so they know what
 * there is to give out).
 */
@Injectable()
export class LeadImportService implements OnModuleInit {
  private readonly logger = new Logger(LeadImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
    private readonly leadNotifications: LeadNotificationsService,
    private readonly storage: LeadImportStorageService,
  ) {}

  /** Imports run inside this process, so one still "processing" at startup was cut off by a restart. */
  async onModuleInit(): Promise<void> {
    const { count } = await this.prisma.leadImportBatch.updateMany({
      where: { status: LeadImportStatus.PROCESSING },
      data: {
        status: LeadImportStatus.FAILED,
        completedAt: new Date(),
        error:
          'The server restarted before this upload finished. Leads already imported from it are in the CRM — remove those rows before uploading the file again, or they will be added twice.',
      },
    });
    if (count > 0) {
      this.logger.warn(`Marked ${count} interrupted lead upload(s) as failed`);
    }
  }

  /**
   * Counts what a sheet holds before it's uploaded, so the uploader can
   * decide who gets how many: rows that would become new leads and rows that
   * can't be read. Nothing is saved.
   */
  async previewImport(actor: AuthenticatedUser, file: Express.Multer.File | undefined) {
    const { buffer, fileName, ext } = this.checkFile(file);
    const sheet = await this.parseFile(buffer, ext);
    const projectIdByName = await this.projectIdsByName(actor.organizationId);

    const invalidCount = sheet.rows.filter((row) => !this.toLeadFields(row, projectIdByName).fields).length;

    return {
      fileName,
      totalRows: sheet.rows.length,
      newLeadCount: sheet.rows.length - invalidCount,
      duplicateCount: 0,
      invalidCount,
      ignoredColumns: sheet.ignoredColumns,
    };
  }

  async startImport(actor: AuthenticatedUser, file: Express.Multer.File | undefined, request: ImportAllocationRequest = {}) {
    const { buffer, size, fileName, ext } = this.checkFile(file);
    const { mode, managers, quotas } = await this.resolveAllocation(actor, request);
    const sheet = await this.parseFile(buffer, ext);
    if (quotas) {
      const givenOut = quotas.reduce((sum, q) => sum + q.count, 0);
      if (givenOut > sheet.rows.length) {
        throw new BadRequestException(
          `You gave out ${givenOut.toLocaleString('en-IN')} leads, but this sheet only has ${sheet.rows.length.toLocaleString('en-IN')}`,
        );
      }
    }
    const uploader = await this.prisma.user.findUniqueOrThrow({
      where: { id: actor.userId },
      select: { firstName: true, lastName: true },
    });

    const storageKey = await this.storage.save(buffer, ext);
    let batch: BatchWithRelations;
    try {
      batch = await this.prisma.leadImportBatch.create({
        data: {
          organizationId: actor.organizationId,
          uploadedById: actor.userId,
          fileName,
          totalRows: sheet.rows.length,
          ignoredColumns: sheet.ignoredColumns,
          fileStorageKey: storageKey,
          fileMimeType: SHEET_MIME_TYPES[ext],
          fileSizeBytes: size,
          allocationMode: mode,
          collaborators: { create: managers.map((m) => ({ managerId: m.id })) },
        },
        include: BATCH_INCLUDE,
      });
    } catch (error) {
      await this.storage.delete(storageKey);
      throw error;
    }

    // Deliberately not awaited: the response returns right away and the
    // uploader's screen polls getBatch() for progress. processBatch never
    // rejects — any failure is recorded on the batch.
    void this.processBatch(batch.id, actor, `${uploader.firstName} ${uploader.lastName}`, fileName, sheet, {
      mode,
      managerIds: managers.map((m) => m.id),
      managerNames: managers.map((m) => `${m.firstName} ${m.lastName}`),
      quotas,
    });

    return toBatchResponse(batch);
  }

  /** The upload's name and type, once it's known to be a sheet we can read. */
  private checkFile(file: Express.Multer.File | undefined) {
    if (!file) {
      throw new BadRequestException('Choose an Excel (.xlsx) or CSV file to upload');
    }
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      throw new BadRequestException('This file is larger than 10 MB — split it into smaller files');
    }

    const fileName = uploadedFileName(file);
    const ext = extname(fileName).toLowerCase();
    if (ext === '.xls') {
      throw new BadRequestException('Old-style .xls files can’t be read — open it in Excel, save it as .xlsx, then upload that');
    }
    if (ext !== '.xlsx' && ext !== '.csv') {
      throw new BadRequestException('Upload an Excel (.xlsx) or CSV file');
    }
    return { buffer: file.buffer, size: file.size, fileName, ext };
  }

  private async projectIdsByName(organizationId: string): Promise<Map<string, string>> {
    const projects = await this.prisma.project.findMany({ where: { organizationId }, select: { id: true, name: true } });
    return new Map(projects.map((p) => [p.name.trim().toLowerCase(), p.id]));
  }

  /** One upload's progress and outcome — their own team's uploads, unless the actor is org-wide. */
  async getBatch(actor: AuthenticatedUser, id: string) {
    const batch = await this.prisma.leadImportBatch.findFirst({
      where: { id, organizationId: actor.organizationId, ...uploadsWhere(actor) },
      include: BATCH_INCLUDE,
    });
    if (!batch) {
      throw new NotFoundException('Upload not found');
    }
    return toBatchResponse(batch);
  }

  /**
   * The upload history, newest first — every sheet in the org for org-wide
   * people, otherwise the ones they or their team uploaded: when, by whom,
   * shared with which collaborators, and how it went. Row-level issues are
   * left out here; getBatch has them.
   */
  async listBatches(actor: AuthenticatedUser, page = 1, pageSize = 25) {
    const where: Prisma.LeadImportBatchWhereInput = { organizationId: actor.organizationId, ...uploadsWhere(actor) };
    const [batches, total] = await Promise.all([
      this.prisma.leadImportBatch.findMany({
        where,
        include: BATCH_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.leadImportBatch.count({ where }),
    ]);

    return {
      items: batches.map(({ issues: _issues, ...batch }) => toBatchResponse({ ...batch, issues: null })),
      total,
      page,
      pageSize,
    };
  }

  /** The sheet exactly as it was uploaded, to download — from the uploads the actor can see. */
  async openFile(actor: AuthenticatedUser, id: string) {
    const batch = await this.prisma.leadImportBatch.findFirst({
      where: { id, organizationId: actor.organizationId, ...uploadsWhere(actor) },
      select: { fileName: true, fileStorageKey: true, fileMimeType: true },
    });
    if (!batch) {
      throw new NotFoundException('Upload not found');
    }
    if (!batch.fileStorageKey) {
      throw new NotFoundException('The original file wasn’t kept for this upload — it was made before uploaded sheets were stored');
    }

    const file = await this.storage.open(batch.fileStorageKey);
    if (!file) {
      this.logger.warn(`Lead sheet file ${batch.fileStorageKey} for upload ${id} is missing from disk`);
      throw new NotFoundException('The original file for this upload is missing from storage');
    }

    return {
      ...file,
      fileName: batch.fileName,
      mimeType: batch.fileMimeType ?? 'application/octet-stream',
    };
  }

  /**
   * Who the sheet goes to. Anyone uploading may send it to everyone (their
   * whole team, or the whole org for org-wide people) or pick managers —
   * including managers of other teams, as collaborators — and picks
   * themselves to take a share. A client from before there was a choice
   * sends no mode: an org-wide uploader's sheet then goes to everyone, anyone
   * else's to themselves and their collaborators.
   */
  private async resolveAllocation(
    actor: AuthenticatedUser,
    { allocationMode, managerIds, customAllocations, collaboratorIds = [] }: ImportAllocationRequest,
  ): Promise<{
    mode: LeadImportAllocationMode;
    managers: { id: string; firstName: string; lastName: string }[];
    quotas?: UploadQuota[];
  }> {
    if (allocationMode && collaboratorIds.length > 0) {
      throw new BadRequestException('Send the picked managers as managerIds — collaboratorIds can’t be combined with allocationMode');
    }
    if (allocationMode === LeadImportAllocationMode.CUSTOM) {
      if (managerIds?.length) {
        throw new BadRequestException('A custom split names its people in customAllocations, not managerIds');
      }
      return { mode: allocationMode, managers: [], quotas: await this.resolveQuotas(actor, customAllocations) };
    }
    if (customAllocations) {
      throw new BadRequestException('customAllocations only goes with the CUSTOM allocation mode');
    }

    const teamUploader = !isOrgWide(actor);
    const mode =
      allocationMode ?? (teamUploader ? LeadImportAllocationMode.MANAGERS_AND_TEAMS : LeadImportAllocationMode.ALL_TEAMS);
    const olderClientIds = !allocationMode && teamUploader ? [actor.userId, ...collaboratorIds] : collaboratorIds;
    const ids = [...new Set(managerIds ?? olderClientIds)];

    if (mode === LeadImportAllocationMode.ALL_TEAMS) {
      if (ids.length > 0) {
        throw new BadRequestException('Managers are only picked when the sheet is shared with specific managers — this upload goes to every team');
      }
      return { mode, managers: [] };
    }
    if (ids.length === 0) {
      throw new BadRequestException('Pick at least one manager to share this sheet with');
    }

    // "Managers": anyone who leads a team (Director down to RM, or a legacy Manager).
    const managers = await this.prisma.user.findMany({
      where: {
        id: { in: ids },
        organizationId: actor.organizationId,
        role: UserRole.MANAGER,
        isActive: true,
        isDeleted: false,
      },
      select: { id: true, firstName: true, lastName: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    if (managers.length !== ids.length) {
      throw new BadRequestException('One or more of the picked managers aren’t active managers in your organization');
    }
    return { mode, managers };
  }

  /**
   * A custom split, as the upload form sends it: who gets how many leads.
   * An org-wide uploader can name any manager or team member; anyone else
   * themselves, anyone in their own team, or another team's manager (a
   * collaborator). Unlike the equal-share modes, people get their number
   * even if they're absent today: the uploader named them.
   */
  private async resolveQuotas(actor: AuthenticatedUser, raw: string | undefined): Promise<UploadQuota[]> {
    let entries: unknown;
    try {
      entries = JSON.parse(raw ?? '');
    } catch {
      entries = null;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new BadRequestException('Give at least one person a number of leads');
    }
    if (entries.length > MAX_CUSTOM_RECIPIENTS) {
      throw new BadRequestException(`A sheet can be split between at most ${MAX_CUSTOM_RECIPIENTS} people`);
    }

    const countByUser = new Map<string, number>();
    for (const entry of entries as { userId?: unknown; count?: unknown }[]) {
      const { userId, count } = entry ?? {};
      if (typeof userId !== 'string' || !userId || typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
        throw new BadRequestException('Each person needs a whole number of leads, 1 or more');
      }
      if (countByUser.has(userId)) {
        throw new BadRequestException('Each person can only be listed once');
      }
      countByUser.set(userId, count);
    }

    const users = await this.prisma.user.findMany({
      where: {
        id: { in: [...countByUser.keys()] },
        organizationId: actor.organizationId,
        // The uploader can always keep leads themselves ("Just me"), an Admin included.
        OR: [{ role: { in: [UserRole.MANAGER, ...INDIVIDUAL_CONTRIBUTOR_ROLES] } }, { id: actor.userId }],
        isActive: true,
        isDeleted: false,
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        role: true,
        managerId: true,
        manager: { select: { firstName: true, lastName: true } },
      },
    });
    if (users.length !== countByUser.size) {
      throw new BadRequestException('One or more of the people picked aren’t active managers or team members in your organization');
    }
    if (!isOrgWide(actor) && users.some((u) => !isTeamMember(actor, u) && u.role !== UserRole.MANAGER)) {
      throw new ForbiddenException('You can only give leads to yourself, people in your team, or another team’s manager');
    }

    const userById = new Map(users.map((u) => [u.id, u]));
    return [...countByUser].map(([userId, count]) => {
      const user = userById.get(userId)!;
      const name = `${user.firstName} ${user.lastName}`;
      const isManager = user.role === UserRole.MANAGER;
      return {
        userId,
        name,
        count,
        team: {
          managerId: isManager ? userId : user.managerId,
          managerName: isManager ? name : user.manager ? `${user.manager.firstName} ${user.manager.lastName}` : null,
          members: [],
        },
      };
    });
  }

  /** Blank upload sheet with the expected columns, plus an instructions sheet. */
  async buildTemplate(): Promise<Buffer> {
    const workbook = new Workbook();

    // Only headers on the upload sheet — an example row left in by mistake
    // would be imported as a real lead. Examples live on the instructions sheet.
    const leads = workbook.addWorksheet('Leads', { views: [{ state: 'frozen', ySplit: 1 }] });
    leads.columns = IMPORT_COLUMNS.map((c) => ({ header: c.header, key: c.field, width: Math.max(14, c.header.length + 4) }));
    leads.getRow(1).font = { bold: true };
    IMPORT_COLUMNS.forEach((c, i) => {
      if (c.required) {
        leads.getRow(1).getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE68A' } };
      }
    });
    // Text, so Excel keeps a leading + or 0 on mobile numbers.
    leads.getColumn('phone').numFmt = '@';

    const help = workbook.addWorksheet('Instructions');
    help.columns = [
      { header: 'Column', key: 'header', width: 24 },
      { header: 'Required', key: 'required', width: 10 },
      { header: 'What to enter', key: 'hint', width: 70 },
      { header: 'Example', key: 'example', width: 26 },
    ];
    help.getRow(1).font = { bold: true };
    for (const c of IMPORT_COLUMNS) {
      help.addRow({ header: c.header, required: c.required ? 'Yes' : '', hint: c.hint, example: c.example });
    }
    help.addRow({});
    for (const note of [
      'Enter one lead per row on the Leads sheet, starting right under the header row.',
      'A lead with more than one mobile number: put them all in the Mobile No. cell separated by commas, e.g. "9876543210, 9123456789". The first is the main number; the others are saved as alternate numbers of the same lead.',
      'Keep the Mobile No. column formatted as Text (Home → Number → Text) — otherwise Excel reads comma-separated numbers as one long number and the digits are lost.',
      'Every row is imported as a new lead, even when its mobile number is already in the CRM or repeated in the sheet — remove any rows you don’t want added again.',
      'Leads are marked as provided by you. When uploading, you choose who gets them: everyone in your team who receives leads, one after another; or specific managers — each picked manager gets an equal share, kept to themselves or spread across their team; or a custom split, where you say how many leads each person gets.',
      `Up to ${MAX_IMPORT_ROWS.toLocaleString('en-IN')} leads and 10 MB per file. Columns not listed above are ignored.`,
    ]) {
      help.addRow({ header: 'Note', hint: note });
    }

    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  // --- Reading the file -----------------------------------------------------

  private async parseFile(buffer: Buffer, ext: string): Promise<ParsedSheet> {
    const workbook = new Workbook();
    let worksheets: Worksheet[];
    try {
      if (ext === '.csv') {
        // Identity map: keep every cell as typed instead of letting the
        // reader guess numbers and dates (it would strip a phone's leading +).
        worksheets = [await workbook.csv.read(Readable.from(buffer), { map: (value: unknown) => value })];
      } else {
        // exceljs types its input as its own ArrayBuffer-shaped Buffer; a Node Buffer is what it reads at runtime.
        await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
        worksheets = workbook.worksheets;
      }
    } catch (error) {
      this.logger.warn(`Could not read uploaded lead sheet: ${error}`);
      throw new BadRequestException('This file couldn’t be read as a spreadsheet. Check that it opens in Excel, then upload it again.');
    }

    for (const worksheet of worksheets) {
      const lastCandidate = Math.min(worksheet.rowCount, HEADER_SEARCH_ROWS);
      for (let r = 1; r <= lastCandidate; r++) {
        const mapping = mapHeaderRow(this.rowTexts(worksheet, r));
        if (mapping) return this.readRows(worksheet, r, mapping);
      }
    }

    throw new BadRequestException(
      'Couldn’t find the column headers. The sheet needs a header row with at least "Customer Name" and "Mobile No." — download the template to see every column.',
    );
  }

  private rowTexts(worksheet: Worksheet, rowNumber: number): Map<number, string> {
    const cells = new Map<number, string>();
    worksheet.getRow(rowNumber).eachCell((cell, col) => cells.set(col, cellText(cellInput(cell.value))));
    return cells;
  }

  private readRows(worksheet: Worksheet, headerRow: number, mapping: HeaderMapping): ParsedSheet {
    const rows: SheetRow[] = [];

    for (let r = headerRow + 1; r <= worksheet.rowCount; r++) {
      const values: SheetRow['values'] = {};
      const raw: SheetRow['raw'] = {};
      let hasLeadData = false;

      worksheet.getRow(r).eachCell((cell, col) => {
        const value = cellInput(cell.value);
        if (value === null) return;
        const header = mapping.headers.get(col);
        if (header) raw[header] = toRawValue(value);
        const field = mapping.fields.get(col);
        if (field) {
          values[field] = value;
          hasLeadData = true;
        }
      });

      if (!hasLeadData) continue; // blank line
      rows.push({ rowNumber: r, values, raw });
      if (rows.length > MAX_IMPORT_ROWS) {
        throw new BadRequestException(
          `This file has more than ${MAX_IMPORT_ROWS.toLocaleString('en-IN')} leads — split it into smaller files and upload them one at a time.`,
        );
      }
    }

    if (rows.length === 0) {
      throw new BadRequestException('No leads found under the header row.');
    }
    return { rows, ignoredColumns: mapping.ignored };
  }

  // --- Importing the rows ---------------------------------------------------

  private async processBatch(
    batchId: string,
    actor: AuthenticatedUser,
    uploaderName: string,
    fileName: string,
    sheet: ParsedSheet,
    {
      mode,
      managerIds,
      managerNames,
      quotas,
    }: { mode: LeadImportAllocationMode; managerIds: string[]; managerNames: string[]; quotas?: UploadQuota[] },
  ): Promise<void> {
    const { organizationId } = actor;
    const teamUploader = !isOrgWide(actor);
    const providedBy = `${actorTitle(actor)} ${uploaderName}`;
    // With nobody available among those picked — or leads left over once a
    // custom split is used up — the leads of an uploader who isn't org-wide
    // fall back to the uploader themselves: left unassigned, they'd drop out
    // of view (unassigned leads are the org-wide people's to hand out).
    const fallbackAssignee = teamUploader
      ? {
          userId: actor.userId,
          name: uploaderName,
          team: { managerId: actor.userId, managerName: uploaderName, members: [] },
        }
      : null;
    const counts = { processedRows: 0, createdCount: 0, duplicateCount: 0, failedCount: 0 };
    // Rows that weren't imported are kept apart from mere warnings, so a
    // sheet full of warnings can't crowd them out of the stored list.
    const skipped: ImportIssue[] = [];
    const warned: ImportIssue[] = [];
    const addIssue = (issue: ImportIssue) => {
      const list = issue.level === 'warning' ? warned : skipped;
      if (list.length < MAX_STORED_ISSUES) list.push(issue);
    };
    const allocation = new Map<string, BulkAllocationRow>();
    let failure: string | null = null;

    try {
      const splitter: UploadSplitter = quotas
        ? new QuotaSplitter(quotas)
        : await this.allocationService.createTeamSplitter(
            organizationId,
            mode === LeadImportAllocationMode.ALL_TEAMS
              ? undefined
              : { ids: managerIds, withTeams: mode === LeadImportAllocationMode.MANAGERS_AND_TEAMS },
            teamUploader ? actor.userId : null,
          );
      const projectIdByName = await this.projectIdsByName(organizationId);
      let lastFlush = Date.now();

      for (const row of sheet.rows) {
        try {
          const { fields, warnings, error } = this.toLeadFields(row, projectIdByName);
          if (error || !fields) {
            counts.failedCount++;
            addIssue({ row: row.rowNumber, level: 'error', message: error ?? 'Could not be read' });
            continue;
          }

          // No duplicate check here: a number already in the CRM, or repeated
          // in the sheet, still becomes a lead of its own.
          const phoneKeys = normalizePhones([fields.phone, ...fields.alternatePhones]);

          warnings.forEach(addIssue);
          const assignee = splitter.next() ?? fallbackAssignee;
          const team =
            assignee?.team.managerName && assignee.userId !== assignee.team.managerId
              ? ` (${assignee.team.managerName}’s team)`
              : '';

          await this.prisma.lead.create({
            data: {
              ...fields,
              organizationId,
              phoneNormalized: phoneKeys[0] ?? null,
              receivedAt: fields.receivedAt ?? new Date(),
              rawPayload: row.raw,
              status: assignee ? LeadStatus.ASSIGNED : LeadStatus.NEW,
              assignedToId: assignee?.userId ?? null,
              assignedAt: assignee ? new Date() : null,
              intakeChannel: LeadIntakeChannel.BULK_UPLOAD,
              importBatchId: batchId,
              activityLogs: {
                create: {
                  type: LeadActivityType.CREATED,
                  description: `Lead provided by ${providedBy} via Excel upload (${fileName}, row ${row.rowNumber})${
                    assignee ? ` and assigned to ${assignee.name}${team}` : ` — ${NOBODY_AVAILABLE[mode]}, so it was left unassigned`
                  }`,
                  performedById: actor.userId,
                  metadata: {
                    importBatchId: batchId,
                    row: row.rowNumber,
                    assignedToId: assignee?.userId ?? null,
                    source: fields.source,
                    intakeChannel: LeadIntakeChannel.BULK_UPLOAD,
                  },
                },
              },
            },
          });
          counts.createdCount++;

          if (assignee) {
            const tally = allocation.get(assignee.userId) ?? {
              userId: assignee.userId,
              name: assignee.name,
              managerId: assignee.team.managerId,
              managerName: assignee.team.managerName,
              count: 0,
            };
            tally.count++;
            allocation.set(assignee.userId, tally);
          }
        } catch (error) {
          counts.failedCount++;
          addIssue({ row: row.rowNumber, level: 'error', message: 'Could not be saved — upload this row again' });
          this.logger.error(`Lead import ${batchId}: row ${row.rowNumber} failed: ${error}`);
        } finally {
          counts.processedRows++;
          if (Date.now() - lastFlush >= PROGRESS_FLUSH_MS) {
            await this.prisma.leadImportBatch.update({ where: { id: batchId }, data: counts });
            lastFlush = Date.now();
          }
        }
      }
    } catch (error) {
      this.logger.error(`Lead import ${batchId} stopped part-way: ${error}`);
      failure =
        'Something went wrong part-way through this upload. Leads already imported from it are in the CRM — remove those rows before uploading the file again, or they will be added twice.';
    }

    const allocationRows = [...allocation.values()].sort(
      (a, b) => (a.managerName ?? '').localeCompare(b.managerName ?? '') || a.name.localeCompare(b.name),
    );

    try {
      await this.prisma.leadImportBatch.update({
        where: { id: batchId },
        data: {
          ...counts,
          status: failure ? LeadImportStatus.FAILED : LeadImportStatus.COMPLETED,
          error: failure,
          completedAt: new Date(),
          issues: [...skipped, ...warned] as unknown as Prisma.InputJsonArray,
          allocation: allocationRows as unknown as Prisma.InputJsonArray,
        },
      });
    } catch (error) {
      this.logger.error(`Lead import ${batchId}: could not record the result: ${error}`);
    }

    await this.leadNotifications.notifyBulkUpload({
      organizationId,
      uploader: { id: actor.userId, name: uploaderName, role: actor.role, title: actorTitle(actor) },
      allocationMode: mode,
      managerNames,
      fileName,
      createdCount: counts.createdCount,
      allocation: allocationRows,
    });

    this.logger.log(
      `Lead import ${batchId} (${fileName}) by ${actor.email}: ${counts.createdCount} created, ` +
        `${counts.duplicateCount} duplicate(s), ${counts.failedCount} failed of ${sheet.rows.length}`,
    );
  }

  /**
   * One row's lead fields. A missing/invalid name or mobile number rejects
   * the row; any other value that can't be used is left blank with a warning.
   */
  private toLeadFields(
    row: SheetRow,
    projectIdByName: Map<string, string>,
  ): { fields?: LeadFields; warnings: ImportIssue[]; error?: string } {
    const v = row.values;
    const warnings: ImportIssue[] = [];
    const warn = (message: string) => warnings.push({ row: row.rowNumber, level: 'warning', message });

    const text = (field: ImportField): string | undefined => cellText(v[field] ?? null).slice(0, MAX_TEXT_LENGTH) || undefined;

    function optional<T>(field: ImportField, label: string, parse: (value: CellInput) => T | undefined): T | undefined {
      const raw = v[field];
      if (raw == null || cellText(raw) === '') return undefined;
      const parsed = parse(raw);
      if (parsed === undefined) warn(`${label} "${cellText(raw)}" wasn’t recognised — left blank`);
      return parsed;
    }

    const fullName = text('fullName')?.slice(0, 200);
    if (!fullName) return { warnings, error: 'Customer Name is empty — skipped' };

    const { phones, invalid, mangled } = parsePhones(v.phone ?? null);
    if (mangled) {
      return {
        warnings,
        error:
          'Mobile No. was turned into one long number by Excel — format the column as Text, re-type the numbers separated by commas, then upload again — skipped',
      };
    }
    const [phone, ...otherPhones] = phones;
    if (!phone) {
      return {
        warnings,
        error: v.phone != null ? `Mobile No. "${cellText(v.phone)}" isn’t a valid number — skipped` : 'Mobile No. is empty — skipped',
      };
    }
    for (const bad of invalid) warn(`Mobile No. "${bad}" isn’t a valid number — left out`);

    let source: LeadSource = DEFAULT_IMPORT_SOURCE;
    if (text('source')) {
      const parsed = parseSource(v.source ?? null);
      if (parsed) source = parsed;
      else warn(`Lead Source "${text('source')}" wasn’t recognised — saved as ${formatSourceLabel(DEFAULT_IMPORT_SOURCE)}`);
    }

    const projectName = text('project');
    const projectId = projectName ? projectIdByName.get(projectName.toLowerCase()) : undefined;
    if (projectName && !projectId) {
      warn(`Project "${projectName}" isn’t one of your projects — kept as the lead’s property interest`);
    }

    const budget = optional('budget', 'Budget', parseBudget);
    let budgetMin = budget?.min ?? optional('budgetMin', 'Budget Min', parseAmount);
    let budgetMax = budget?.max ?? optional('budgetMax', 'Budget Max', parseAmount);
    if (budgetMin != null && budgetMax != null && budgetMin > budgetMax) {
      [budgetMin, budgetMax] = [budgetMax, budgetMin];
    }

    return {
      warnings,
      fields: {
        fullName,
        phone,
        ...alternatePhoneFields(phone, otherPhones),
        source,
        email: optional('email', 'Email', parseEmail),
        receivedAt: optional('leadDate', 'Lead Date', parseDate),
        city: text('city'),
        projectId,
        propertyInterest: text('propertyInterest') ?? (projectId ? undefined : projectName),
        unitType: text('unitType'),
        budgetMin,
        budgetMax,
        plotSizeSqFt: optional('plotSizeSqFt', 'Plot Size', parsePlotSize),
        purpose: optional('purpose', 'Purpose', parsePurpose),
        leadTemperature: optional('leadTemperature', 'Lead Temperature', parseTemperature),
        lastContactedAt: optional('lastContactedAt', 'Last Contact Date', parseDate),
        nextFollowUpAt: optional('nextFollowUpAt', 'Next Follow-up Date', parseDate),
        siteVisitDate: optional('siteVisitDate', 'Site Visit Date', parseDate),
        visitStatus: optional('visitStatus', 'Visit Status', parseVisitStatus),
        mainObjection: text('mainObjection'),
        bookingProbability: optional('bookingProbability', 'Booking Probability', parseProbability),
        bookingStatus: optional('bookingStatus', 'Booking Status', parseBookingStatus),
        bookingValue: optional('bookingValue', 'Booking Value', parseAmount),
        lostNurtureReason: text('lostNurtureReason'),
        remarks: text('remarks'),
      },
    };
  }
}
