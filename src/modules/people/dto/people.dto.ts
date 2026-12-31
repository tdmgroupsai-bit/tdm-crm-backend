import { Transform } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const emptyToNull = ({ value }: { value: unknown }) => (value === '' ? null : value);

export class CreatePersonDto {
  // Lower-cased on the way in: login looks the account up by email.toLowerCase().
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail()
  email!: string;

  /** Temporary password, emailed with the invite; they change it after signing in. */
  @IsString()
  @MinLength(8)
  password!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  firstName!: string;

  @Transform(trim)
  @IsString()
  @MaxLength(80)
  lastName!: string;

  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(40)
  employeeCode?: string;

  @IsUUID()
  designationId!: string;

  /** Who they report to. Required for everyone but an MD. */
  @IsOptional()
  @IsUUID()
  managerId?: string;

  /** Only used for a designation placed in a region (RSH). Optional — can be set later. */
  @IsOptional()
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  regionId?: string | null;

  /** Only used for a designation placed in a segment (SSH). Optional — can be set later. */
  @IsOptional()
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  segmentId?: string | null;

  @IsOptional()
  @IsDateString()
  dateOfJoining?: string;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  projectIds?: string[];
}

export class UpdatePersonDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  firstName?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  lastName?: string;

  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone?: string;

  @IsOptional()
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(40)
  employeeCode?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsDateString()
  dateOfJoining?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  regionId?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  segmentId?: string | null;

  /** Replaces the person's project assignments. */
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  projectIds?: string[];
}

export const MOVE_LEADS_MODES = ['MOVE_WITH_PERSON', 'REDISTRIBUTE_IN_OLD_TEAM'] as const;
export type MoveLeadsMode = (typeof MOVE_LEADS_MODES)[number];

export class MovePersonDto {
  @IsUUID()
  newManagerId!: string;

  /** Their open leads go with them, or stay and are round-robined across the old team. */
  @IsIn(MOVE_LEADS_MODES)
  leadsMode!: MoveLeadsMode;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export const DEACTIVATE_LEADS_MODES = ['ASSIGN_TO', 'ROUND_ROBIN_TEAM'] as const;
export type DeactivateLeadsMode = (typeof DEACTIVATE_LEADS_MODES)[number];

export class DeactivatePersonDto {
  @IsIn(DEACTIVATE_LEADS_MODES)
  leadsMode!: DeactivateLeadsMode;

  /** ASSIGN_TO: who gets all their open leads. */
  @ValidateIf((o: DeactivatePersonDto) => o.leadsMode === 'ASSIGN_TO')
  @IsUUID()
  assignToUserId?: string;

  /** Who their direct reports report to from now on (default: the person's own manager). */
  @IsOptional()
  @IsUUID()
  newManagerForReportsId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class NameDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;
}

export class UpdateTerritoryDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class SetSystemAdminDto {
  @IsBoolean()
  isSystemAdmin!: boolean;
}
