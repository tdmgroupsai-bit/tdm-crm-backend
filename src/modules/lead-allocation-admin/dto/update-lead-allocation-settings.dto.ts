import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { LeadAllocationMode } from '@prisma/client';

export class UpdateLeadAllocationSettingsDto {
  @ApiProperty({ enum: LeadAllocationMode })
  @IsEnum(LeadAllocationMode)
  mode!: LeadAllocationMode;
}