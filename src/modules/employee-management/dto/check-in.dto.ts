import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString } from 'class-validator';
import { AttendanceStatus } from '@prisma/client';

const CHECK_IN_STATUSES = [AttendanceStatus.PRESENT, AttendanceStatus.HALF_DAY, AttendanceStatus.ON_SITE_VISIT];

export class CheckInDto {
  @ApiProperty({
    enum: CHECK_IN_STATUSES,
    example: AttendanceStatus.PRESENT,
    description: 'How today should be recorded at check-in time',
  })
  @IsEnum(CHECK_IN_STATUSES)
  dayType!: AttendanceStatus;

  @ApiProperty({ required: false, example: 'Site visit at Bandra project' })
  @IsOptional()
  @IsString()
  notes?: string;
}
