import { ApiProperty } from '@nestjs/swagger';
import { LeadSource, PlotSizeUnit } from '@prisma/client';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

export class CreateProjectDto {
  @ApiProperty({ required: true, example: 'Sunrise Meadows Phase 2' })
  @IsString()
  name!: string;

  @ApiProperty({ required: false, example: '3BHK residential plots near the ring road' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false, example: 'Bicholi Mardana, Indore' })
  @IsOptional()
  @IsString()
  location?: string;

  @ApiProperty({ required: false, example: 4500000 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @ApiProperty({ required: false, example: 1200 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  plotSize?: number;

  @ApiProperty({ enum: PlotSizeUnit, required: false, default: PlotSizeUnit.SQFT })
  @IsOptional()
  @IsEnum(PlotSizeUnit)
  plotSizeUnit?: PlotSizeUnit;

  @ApiProperty({ enum: LeadSource, isArray: true, required: false, example: ['NINETYNINE_ACRES', 'HOUSING_COM'] })
  @IsOptional()
  @IsArray()
  @IsEnum(LeadSource, { each: true })
  activePlatforms?: LeadSource[];

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
