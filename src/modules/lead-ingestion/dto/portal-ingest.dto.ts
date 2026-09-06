import { ApiProperty } from '@nestjs/swagger';
import { LeadSource } from '@prisma/client';
import { IsEmail, IsEnum, IsNotEmpty, IsObject, IsOptional, IsString } from 'class-validator';

export class PortalIngestDto {
  @ApiProperty({
    enum: [LeadSource.NINETYNINE_ACRES, LeadSource.HOUSING_COM, LeadSource.NOBROKER],
    description: 'The originating external portal',
  })
  @IsEnum(LeadSource)
  source!: LeadSource;

  @ApiProperty({ description: "The portal's own unique identifier for this lead, used for deduplication" })
  @IsNotEmpty()
  @IsString()
  sourceLeadId!: string;

  @ApiProperty({ example: 'Priya Sharma' })
  @IsNotEmpty()
  @IsString()
  fullName!: string;

  @ApiProperty({ example: '+919812345678' })
  @IsNotEmpty()
  @IsString()
  phone!: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiProperty({ required: false, example: '2BHK in Andheri West' })
  @IsOptional()
  @IsString()
  propertyInterest?: string;

  @ApiProperty({
    required: false,
    description: 'Full raw payload as received from the portal, preserved for auditing/debugging',
  })
  @IsOptional()
  @IsObject()
  rawPayload?: Record<string, unknown>;
}
