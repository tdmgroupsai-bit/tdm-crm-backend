import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class AddLeadCollaboratorDto {
  @ApiProperty({ description: 'The person to add — any active member of the organization other than the assignee' })
  @IsNotEmpty()
  @IsString()
  userId!: string;

  @ApiPropertyOptional({ description: 'Why they are on the lead, e.g. "handles the site visit"', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
