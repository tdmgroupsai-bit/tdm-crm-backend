import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString } from 'class-validator';

/** Multipart form fields sent alongside the uploaded sheet. */
export class ImportLeadsDto {
  @ApiProperty({
    required: false,
    type: [String],
    description:
      'Managers only: other Managers whose teams share this sheet with the uploader’s own team. ' +
      'Send the field once per id (or as a JSON array). Not allowed on an Admin’s upload, which is shared across every team.',
  })
  @IsOptional()
  // Multipart sends one id as a plain string and repeats as an array; a JSON array string is accepted too.
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
    return trimmed ? [trimmed] : [];
  })
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  collaboratorIds?: string[];
}
