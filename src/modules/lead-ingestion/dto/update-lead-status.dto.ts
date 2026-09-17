import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, ValidateIf } from 'class-validator';
import { LeadProgressStage, LeadStatus } from '@prisma/client';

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
}
