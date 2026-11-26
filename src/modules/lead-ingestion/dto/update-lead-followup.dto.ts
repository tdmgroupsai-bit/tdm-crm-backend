import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsDateString, IsEnum, IsInt, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { BookingStatus, LeadPurpose, LeadTemperature, VisitStatus } from '@prisma/client';
import { ReminderOffsets } from './reminder-offsets.decorator';

/**
 * Everything the assigned employee (or their Manager/Admin) tracks about
 * ongoing contact with a lead — surfaced both on the lead detail page
 * ("Follow-Up Management") and as columns on the Excel-style Lead Sheet.
 * All fields optional: callers PATCH only what changed, and null clears a field.
 */
export class UpdateLeadFollowUpDto {
  @ApiProperty({
    required: false,
    type: [String],
    example: ['9123456789'],
    description: "Replaces the lead's alternate numbers (the main number stays as it is); [] clears them",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @Matches(/^\+?[0-9]{7,15}$/, { each: true, message: 'each alternate phone must be a valid phone number' })
  alternatePhones?: string[];

  @ApiProperty({ required: false, example: '2026-09-18T10:30:00.000Z' })
  @IsOptional()
  @IsDateString()
  lastContactedAt?: string | null;

  @ApiProperty({ required: false, example: '2026-09-22T10:30:00.000Z' })
  @IsOptional()
  @IsDateString()
  nextFollowUpAt?: string | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsDateString()
  siteVisitDate?: string | null;

  @ApiProperty({ enum: VisitStatus, required: false })
  @IsOptional()
  @IsEnum(VisitStatus)
  visitStatus?: VisitStatus | null;

  @ApiProperty({ enum: LeadTemperature, required: false })
  @IsOptional()
  @IsEnum(LeadTemperature)
  leadTemperature?: LeadTemperature | null;

  @ApiProperty({ enum: LeadPurpose, required: false })
  @IsOptional()
  @IsEnum(LeadPurpose)
  purpose?: LeadPurpose | null;

  @ApiProperty({ required: false, nullable: true, description: 'Plot size in sq ft — the low end when plotSizeMaxSqFt is set; null clears it' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  plotSizeSqFt?: number | null;

  @ApiProperty({ required: false, nullable: true, description: 'High end of a plot size range, in sq ft; null for a single size' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  plotSizeMaxSqFt?: number | null;

  @ApiProperty({ required: false, nullable: true, example: 2500000, description: 'Budget, or its low end; null clears it' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  budgetMin?: number | null;

  @ApiProperty({ required: false, nullable: true, example: 4000000, description: 'High end of the budget (same as budgetMin for a single amount)' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  budgetMax?: number | null;

  @ApiProperty({ required: false, description: "The customer's main objection so far" })
  @IsOptional()
  @IsString()
  mainObjection?: string | null;

  @ApiProperty({ required: false, minimum: 0, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  bookingProbability?: number | null;

  @ApiProperty({ enum: BookingStatus, required: false })
  @IsOptional()
  @IsEnum(BookingStatus)
  bookingStatus?: BookingStatus | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  bookingValue?: number | null;

  @ApiProperty({ required: false, description: 'Why the lead was lost, or why it is being nurtured instead' })
  @IsOptional()
  @IsString()
  lostNurtureReason?: string | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  remarks?: string | null;

  @ReminderOffsets('next follow-up')
  followUpReminderOffsetsMinutes?: number[];

  @ReminderOffsets('site visit')
  siteVisitReminderOffsetsMinutes?: number[];
}
