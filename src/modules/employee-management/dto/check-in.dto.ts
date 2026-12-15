import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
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

  @ApiProperty({ required: false, example: 19.076, description: 'Latitude at check-in (browser geolocation)' })
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiProperty({ required: false, example: 72.8777, description: 'Longitude at check-in (browser geolocation)' })
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiProperty({ required: false, example: 24.5, description: 'GPS accuracy radius in metres' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  accuracy?: number;
}
