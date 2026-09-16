import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class AssignProjectPresalesDto {
  @ApiProperty({ description: 'User ID of the PRESALES team member to assign to this project' })
  @IsUUID()
  presalesId!: string;
}