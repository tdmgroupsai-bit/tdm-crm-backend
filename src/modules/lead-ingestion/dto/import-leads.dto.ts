import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { LeadImportAllocationMode } from '@prisma/client';

// Multipart sends one id as a plain string and repeats as an array; a JSON array string is accepted too.
function toIdList({ value }: { value: unknown }): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return trimmed ? [trimmed] : [];
}

/** Multipart form fields sent alongside the uploaded sheet. */
export class ImportLeadsDto {
  @ApiProperty({
    required: false,
    enum: LeadImportAllocationMode,
    description:
      'Who gets the sheet’s leads. ALL_TEAMS: everyone who receives leads, one after another — the whole org for ' +
      'org-wide uploaders, otherwise the uploader’s team. MANAGERS_AND_TEAMS: the managers in `managerIds`, each ' +
      'sharing their part with the people in their team who receive leads. MANAGERS_ONLY: those managers themselves. ' +
      'CUSTOM: the people and numbers in `customAllocations`. ' +
      'Left out, an org-wide uploader’s upload is ALL_TEAMS and anyone else’s MANAGERS_AND_TEAMS for themselves.',
  })
  @IsOptional()
  @IsEnum(LeadImportAllocationMode)
  allocationMode?: LeadImportAllocationMode;

  @ApiProperty({
    required: false,
    type: [String],
    description:
      'The managers (anyone who leads a team, in any team) to share the sheet with — required for MANAGERS_AND_TEAMS ' +
      'and MANAGERS_ONLY, not allowed with ALL_TEAMS. Uploaders list themselves to take a share. Send the field once ' +
      'per id (or as a JSON array).',
  })
  @IsOptional()
  @Transform(toIdList)
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  managerIds?: string[];

  @ApiProperty({
    required: false,
    example: '[{"userId":"…","count":200},{"userId":"…","count":300}]',
    description:
      'Required for CUSTOM, not allowed otherwise: a JSON array saying how many of the sheet’s leads each person ' +
      'gets. An org-wide uploader may name any manager or team member; anyone else themselves, their own team or ' +
      'another team’s manager. ' +
      'The numbers can’t add up to more than the sheet has rows.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  customAllocations?: string;

  @ApiProperty({
    required: false,
    type: [String],
    deprecated: true,
    description:
      'Older clients, Managers only: other Managers who share the sheet on top of the uploader. Use `allocationMode` ' +
      'with `managerIds` instead — the two can’t be combined.',
  })
  @IsOptional()
  @Transform(toIdList)
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  collaboratorIds?: string[];
}
