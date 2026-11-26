import { ApiProperty } from '@nestjs/swagger';
import { IsDateString, IsEnum, IsOptional, IsString, ValidateIf } from 'class-validator';
import { LeadProgressStage, LeadStatus } from '@prisma/client';
import { ReminderOffsets } from './reminder-offsets.decorator';

export class UpdateLeadStatusDto {
  @ApiProperty({ enum: LeadStatus, example: LeadStatus.IN_PROGRESS })
  @IsEnum(LeadStatus)
  status!: LeadStatus;

  @ApiProperty({
    enum: LeadProgressStage,
    required: false,
    description: 'Required when status is IN_PROGRESS — which stage the lead is currently at',
  })
  @IsOptional()
  @IsEnum(LeadProgressStage)
  progressStage?: LeadProgressStage;

  @ApiProperty({
    required: false,
    description: 'Free-text description, required when progressStage is OTHER',
  })
  @ValidateIf((dto: UpdateLeadStatusDto) => dto.progressStage === LeadProgressStage.OTHER)
  @IsString()
  progressStageNote?: string;

  @ApiProperty({
    required: false,
    example: '2026-10-28T10:30:00.000Z',
    description:
      'With progressStage SITE_VISIT_SCHEDULED: when the visit is booked for. Saved as the lead\'s site visit date, ' +
      'with its visit status set to Scheduled.',
  })
  @IsOptional()
  @IsDateString()
  siteVisitAt?: string;

  @ReminderOffsets('site visit')
  reminderOffsetsMinutes?: number[];
}
