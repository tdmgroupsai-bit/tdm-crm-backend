import { ApiProperty } from '@nestjs/swagger';
import { IsDateString, IsOptional } from 'class-validator';

export class AttendanceRangeQueryDto {
  @ApiProperty({ required: false, example: '2026-09-01', description: 'Defaults to the start of the current month' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiProperty({ required: false, example: '2026-09-30', description: 'Defaults to today' })
  @IsOptional()
  @IsDateString()
  to?: string;
}
