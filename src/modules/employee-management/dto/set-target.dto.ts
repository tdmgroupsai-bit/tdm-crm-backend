import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { TargetMetric, TargetPeriodType } from '@prisma/client';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Sets (or updates) one target. The period is a type plus a day in it: DAY is
 * that day, WEEK its Monday–Sunday week, MONTH its calendar month, CUSTOM
 * startDate to endDate. The older monthly form (periodYear + periodMonth,
 * no periodType) still works and means MONTH.
 */
export class SetTargetDto {
  @ApiProperty({ example: 'user-uuid' })
  @IsString()
  userId!: string;

  @ApiProperty({ enum: TargetMetric, example: TargetMetric.CALLS })
  @IsEnum(TargetMetric)
  metric!: TargetMetric;

  @ApiProperty({ example: 100, description: 'How many (or, for SALES_AMOUNT, how many rupees)' })
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  targetValue!: number;

  @ApiPropertyOptional({ enum: TargetPeriodType, example: TargetPeriodType.DAY })
  @IsOptional()
  @IsEnum(TargetPeriodType)
  periodType?: TargetPeriodType;

  @ApiPropertyOptional({ example: '2026-11-26', description: 'A day in the period (the first day for CUSTOM)' })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'startDate must be a date like 2026-11-26' })
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-11-30', description: 'Last day — CUSTOM only' })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'endDate must be a date like 2026-11-30' })
  endDate?: string;

  @ApiPropertyOptional({ example: 2026, description: 'Older monthly form' })
  @IsOptional()
  @IsInt()
  @Min(2020)
  @Max(2100)
  periodYear?: number;

  @ApiPropertyOptional({ example: 11, description: 'Older monthly form' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  periodMonth?: number;
}

export class UpdateTargetDto {
  @ApiProperty({ example: 120 })
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  targetValue!: number;
}
