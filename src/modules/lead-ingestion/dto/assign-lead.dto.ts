import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class AssignLeadDto {
  @ApiProperty({ description: 'User ID of the team member the lead should be assigned to' })
  @IsNotEmpty()
  @IsString()
  assignedToId!: string;
}
