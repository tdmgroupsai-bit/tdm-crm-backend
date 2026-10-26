import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsDateString, IsNotEmpty, IsString, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * The "Site visit done" form, sent as multipart/form-data with the photo in
 * the `file` field. The web app prefills these from the lead and its
 * assignee; whatever is sent is what's recorded.
 */
export class CreateSiteVisitDto {
  @ApiProperty({ description: 'The project visited — one of the organization\'s projects' })
  @IsString()
  @IsNotEmpty()
  projectId!: string;

  @ApiProperty({ example: 'Vivek Jain' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  clientName!: string;

  @ApiProperty({ example: '2026-10-26T10:30:00.000Z', description: 'When the visit took place' })
  @IsDateString()
  visitedAt!: string;

  @ApiProperty({ description: 'Who handled the client for the visit' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  clientBy!: string;

  @ApiProperty({ description: 'Who went on the visit with the client' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  visitBy!: string;
}
