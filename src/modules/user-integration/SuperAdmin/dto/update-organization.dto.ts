import { ApiProperty } from '@nestjs/swagger';
import { SubscriptionPlan } from '@prisma/client';
import { IsEmail, IsEnum, IsInt, IsOptional, IsString, Min } from 'class-validator';

export class UpdateOrganizationDto {
  @ApiProperty({ required: false, example: 'Aakash Real Estate Pvt Ltd' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ required: false, example: 'contact@aakashrealty.com' })
  @IsOptional()
  @IsEmail()
  contactEmail?: string;

  @ApiProperty({ required: false, example: '+91 98765 43210' })
  @IsOptional()
  @IsString()
  contactPhone?: string;

  @ApiProperty({ required: false, example: 'MG Road, Indore, MP' })
  @IsOptional()
  @IsString()
  address?: string;

  @ApiProperty({ required: false, example: '23AAAAA0000A1Z5' })
  @IsOptional()
  @IsString()
  gstNumber?: string;

  @ApiProperty({ enum: SubscriptionPlan, required: false })
  @IsOptional()
  @IsEnum(SubscriptionPlan)
  plan?: SubscriptionPlan;

  @ApiProperty({ required: false, example: 20 })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxUsers?: number;

  @ApiProperty({ required: false, example: 500 })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxLeadsPerMonth?: number;
}
