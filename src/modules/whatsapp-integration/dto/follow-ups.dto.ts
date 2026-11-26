import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  BookingStatus,
  LeadProgressStage,
  LeadPurpose,
  LeadSource,
  LeadStatus,
  LeadTemperature,
  VisitStatus,
  WhatsAppBroadcastRecipientStatus,
} from '@prisma/client';

/** Most leads one follow-up can go to. */
export const MAX_BROADCAST_RECIPIENTS = 5000;

/** Stand-ins accepted in projectIds / assignedToIds. */
export const NO_PROJECT = 'none';
export const UNASSIGNED = 'unassigned';

export const FOLLOW_UP_DUE = ['OVERDUE', 'TODAY', 'NEXT_7_DAYS', 'NOT_SET'] as const;
export type FollowUpDue = (typeof FOLLOW_UP_DUE)[number];

export const WHATSAPP_CHAT_FILTERS = ['HAS_CHAT', 'NO_CHAT'] as const;

export const FOLLOW_UP_SORT_FIELDS = [
  'nextFollowUpAt',
  'lastContactedAt',
  'createdAt',
  'fullName',
  'budgetMax',
  'leadTemperature',
] as const;
export type FollowUpSortField = (typeof FOLLOW_UP_SORT_FIELDS)[number];

/** Where a template variable's value comes from, per lead. */
export const PARAMETER_SOURCES = [
  'LEAD_NAME',
  'LEAD_FIRST_NAME',
  'PROJECT_NAME',
  'PROJECT_LOCATION',
  'ASSIGNEE_NAME',
  'SENDER_NAME',
  'ORGANIZATION_NAME',
  'CUSTOM',
] as const;
export type ParameterSource = (typeof PARAMETER_SOURCES)[number];

/** Which of the caller's leads to show — every filter optional, all of them combined with AND. */
export class FollowUpLeadFiltersDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  /** Project ids; "none" = leads without a project. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  projectIds?: string[];

  @IsOptional()
  @IsArray()
  @IsEnum(LeadStatus, { each: true })
  statuses?: LeadStatus[];

  @IsOptional()
  @IsArray()
  @IsEnum(LeadProgressStage, { each: true })
  progressStages?: LeadProgressStage[];

  @IsOptional()
  @IsArray()
  @IsEnum(LeadTemperature, { each: true })
  temperatures?: LeadTemperature[];

  /** User ids; "unassigned" = leads nobody has yet. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  assignedToIds?: string[];

  @IsOptional()
  @IsArray()
  @IsEnum(LeadSource, { each: true })
  sources?: LeadSource[];

  @IsOptional()
  @IsArray()
  @IsEnum(LeadPurpose, { each: true })
  purposes?: LeadPurpose[];

  @IsOptional()
  @IsArray()
  @IsEnum(VisitStatus, { each: true })
  visitStatuses?: VisitStatus[];

  @IsOptional()
  @IsArray()
  @IsEnum(BookingStatus, { each: true })
  bookingStatuses?: BookingStatus[];

  @IsOptional()
  @IsIn(FOLLOW_UP_DUE)
  followUpDue?: FollowUpDue;

  /** Calendar dates (YYYY-MM-DD, India time), both ends included. */
  @IsOptional()
  @IsDateString()
  nextFollowUpFrom?: string;

  @IsOptional()
  @IsDateString()
  nextFollowUpTo?: string;

  /** Not contacted in this many days — leads never contacted included. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3650)
  notContactedForDays?: number;

  /** No WhatsApp follow-up from this page in this many days. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  noFollowUpSentForDays?: number;

  @IsOptional()
  @IsDateString()
  createdFrom?: string;

  @IsOptional()
  @IsDateString()
  createdTo?: string;

  /** Leads whose budget range reaches into budgetMin…budgetMax. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  budgetMin?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  budgetMax?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  unitType?: string;

  @IsOptional()
  @IsIn(WHATSAPP_CHAT_FILTERS)
  whatsappChat?: (typeof WHATSAPP_CHAT_FILTERS)[number];

  /** Opted-out leads are hidden unless this is true (they're never sent to either way). */
  @IsOptional()
  @IsBoolean()
  includeOptedOut?: boolean;
}

export class SearchFollowUpLeadsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => FollowUpLeadFiltersDto)
  filters?: FollowUpLeadFiltersDto;

  @IsOptional()
  @IsIn(FOLLOW_UP_SORT_FIELDS)
  sortBy?: FollowUpSortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number;
}

/** The leads a follow-up goes to: picked by id, or "everyone matching these filters" minus a few. */
export class FollowUpSelectionDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_BROADCAST_RECIPIENTS)
  @IsUUID('4', { each: true })
  leadIds?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => FollowUpLeadFiltersDto)
  filters?: FollowUpLeadFiltersDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_BROADCAST_RECIPIENTS)
  @IsUUID('4', { each: true })
  excludeLeadIds?: string[];
}

export class TemplateParameterDto {
  @IsIn(PARAMETER_SOURCES)
  source!: ParameterSource;

  /** The value for CUSTOM; for the others, what to use when the lead has none (e.g. no project). */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  text?: string;
}

export class CreateFollowUpBroadcastDto {
  @ValidateNested()
  @Type(() => FollowUpSelectionDto)
  selection!: FollowUpSelectionDto;

  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  templateName!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  templateLanguage!: string;

  /** Keyed "header:1", "body:1", "body:first_name"… — one entry per template variable. */
  @IsObject()
  parameters!: Record<string, TemplateParameterDto>;

  @IsBoolean()
  attachBrochure!: boolean;

  /** One project for everyone (its name and brochure); omitted/null = each lead's own project. */
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  /** Set each lead's next follow-up this many days after the send; omitted/null leaves it. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  nextFollowUpInDays?: number | null;
}

export class BroadcastRecipientsQueryDto {
  @IsOptional()
  @IsEnum(WhatsAppBroadcastRecipientStatus)
  status?: WhatsAppBroadcastRecipientStatus;
}

export class ListBroadcastsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}
