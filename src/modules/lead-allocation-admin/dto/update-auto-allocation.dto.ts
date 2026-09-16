import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class UpdateAutoAllocationDto {
  @ApiProperty({
    description: 'true = AutoPilot (leads auto-assigned via round-robin), false = manual assignment only',
  })
  @IsBoolean()
  enabled!: boolean;
}
