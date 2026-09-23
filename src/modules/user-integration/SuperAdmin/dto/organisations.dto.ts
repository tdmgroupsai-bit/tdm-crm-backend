import { ApiProperty } from '@nestjs/swagger';
import { SubscriptionPlan } from '@prisma/client';
import {
  IsDefined,
  IsEmail,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CreateOrgAdminDto } from './create-org-admin.dto';

export class CreateOrganizationDto {
  @ApiProperty({ example: 'Aakash Real Estate' })
  @IsNotEmpty()
  @IsString()
  name!: string;

  @ApiProperty({ example: 'contact@aakashrealty.com' })
  @IsEmail()
  contactEmail!: string;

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

  @ApiProperty({ enum: SubscriptionPlan, required: false, default: SubscriptionPlan.TRIAL })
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

  @ApiProperty({
    type: CreateOrgAdminDto,
    description:
      'Required — the first Admin for this organization. They are created alongside the org and emailed a welcome + verification link immediately, and the org stays unverified until they click it. Further Admins are added via POST /organizations/:id/admin.',
  })
  @IsDefined({ message: 'First admin details are required to create an organization' })
  @ValidateNested()
  @Type(() => CreateOrgAdminDto)
  admin!: CreateOrgAdminDto;
}
