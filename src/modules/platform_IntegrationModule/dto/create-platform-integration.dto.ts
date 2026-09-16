import { IsEmail, IsEnum, IsOptional, IsString, Matches } from 'class-validator';
import { LeadSource } from '@prisma/client';

export class CreatePlatformIntegrationDto {
  @IsEnum(LeadSource, {
    message: 'platform must be a valid LeadSource enum value',
  })
  platform!: LeadSource;

  // RM details are optional at creation time — often not known yet
  // until the RM actually responds after being contacted.
  @IsOptional()
  @IsString()
  rmName?: string;

  @IsOptional()
  @IsEmail()
  rmEmail?: string;

  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, {
    message: 'rmPhone must be a valid phone number (digits, optional leading +)',
  })
  rmPhone?: string;
}
