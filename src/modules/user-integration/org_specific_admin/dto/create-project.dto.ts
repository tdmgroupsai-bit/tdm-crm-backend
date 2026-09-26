import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString } from 'class-validator';
import { ProjectFieldsDto, trim } from './project-fields.dto';

export class CreateProjectDto extends ProjectFieldsDto {
  @ApiProperty({ required: true, example: 'Sunrise Meadows Phase 2' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiProperty({ required: true, example: 'Super Corridor', description: 'Zone / area as written in the agent\'s rate list' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  zone!: string;

  @ApiProperty({ required: true, example: 'Bicholi Mardana, Indore', description: 'Micro-location of the project' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  location!: string;
}
