import { ApiProperty } from '@nestjs/swagger';
import { OrganizationStatus, SubscriptionPlan } from '@prisma/client';
import { IsEnum, IsOptional, IsString } from 'class-validator';

export class ListOrganizationsQueryDto {
  @ApiProperty({ enum: OrganizationStatus, required: false })
  @IsOptional()
  @IsEnum(OrganizationStatus)
  status?: OrganizationStatus;

  @ApiProperty({ enum: SubscriptionPlan, required: false })
  @IsOptional()
  @IsEnum(SubscriptionPlan)
  plan?: SubscriptionPlan;

  @ApiProperty({ required: false, example: 'aakash' })
  @IsOptional()
  @IsString()
  search?: string;
}
