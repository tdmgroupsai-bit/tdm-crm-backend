import { ApiProperty } from '@nestjs/swagger';
import { CallDirection } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsDateString, IsEnum, IsInt, IsNotEmpty, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';

export const MAX_SYNC_BATCH = 500;

/** One entry from the phone's call log. */
export class SyncCallDto {
  @ApiProperty({ example: '+91 98765 43210', description: 'The number as the phone logged it' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  phone!: string;

  @ApiProperty({ enum: CallDirection })
  @IsEnum(CallDirection)
  direction!: CallDirection;

  @ApiProperty({ example: '2026-10-06T09:15:27.412Z', description: 'When the call started ringing/dialing' })
  @IsDateString()
  startedAt!: string;

  @ApiProperty({ example: 184, description: 'Talk time in seconds — 0 when the call never connected' })
  @IsInt()
  @Min(0)
  @Max(86_400)
  durationSeconds!: number;
}

export class SyncCallsDto {
  @ApiProperty({ type: [SyncCallDto] })
  @IsArray()
  @ArrayMaxSize(MAX_SYNC_BATCH)
  @ValidateNested({ each: true })
  @Type(() => SyncCallDto)
  calls!: SyncCallDto[];
}
