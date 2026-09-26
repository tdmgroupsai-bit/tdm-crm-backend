import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, ValidateIf } from 'class-validator';
import { ProjectFieldsDto, trim } from './project-fields.dto';

// Required fields may be left out of an update, but not cleared: `null`
// still goes through validation (unlike @IsOptional) and is rejected.
const ifPresent = ValidateIf((_dto: unknown, value: unknown) => value !== undefined);

export class UpdateProjectDto extends ProjectFieldsDto {
  @ApiProperty({ required: false, example: 'Sunrise Meadows Phase 2' })
  @ifPresent
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiProperty({ required: false, example: 'Super Corridor' })
  @ifPresent
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  zone?: string;

  @ApiProperty({ required: false, example: 'Bicholi Mardana, Indore' })
  @ifPresent
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  location?: string;
}
