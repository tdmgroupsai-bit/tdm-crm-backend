import { ApiProperty } from '@nestjs/swagger';
import { OtherProjectIds } from './other-project-ids.decorator';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

const PHONE = /^\+?[0-9]{7,15}$/;

/**
 * Edits a lead's own details (who they are and what they want) — not its
 * status, assignee or follow-up tracking, which have their own endpoints.
 * Omit a field to leave it unchanged; send `null` to clear an optional one.
 */
export class UpdateLeadDetailsDto {
  @ApiProperty({ required: false, example: 'Ravi Kumar' })
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  fullName?: string;

  @ApiProperty({ required: false, example: '+919876543210' })
  @ValidateIf((_, v) => v !== undefined)
  @Matches(PHONE, { message: 'phone must be a valid phone number' })
  phone?: string;

  @ApiProperty({ required: false, type: [String], description: "Replaces the lead's other numbers; [] clears them" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @Matches(PHONE, { each: true, message: 'each alternate phone must be a valid phone number' })
  alternatePhones?: string[];

  @ApiProperty({ required: false, nullable: true, example: 'ravi.kumar@example.com' })
  @IsOptional()
  @IsEmail()
  email?: string | null;

  @ApiProperty({ required: false, nullable: true, description: 'Project of interest; null clears it' })
  @IsOptional()
  @IsString()
  projectId?: string | null;

  @OtherProjectIds()
  otherProjectIds?: string[];

  @ApiProperty({ required: false, nullable: true, example: '3BHK Apartment in Bandra' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  propertyInterest?: string | null;

  @ApiProperty({ required: false, nullable: true, example: '3BHK' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  unitType?: string | null;

  @ApiProperty({ required: false, nullable: true, example: 'Jaipur' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string | null;

  @ApiProperty({ required: false, nullable: true, example: 2500000 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  budgetMin?: number | null;

  @ApiProperty({ required: false, nullable: true, example: 4000000 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  budgetMax?: number | null;

  @ApiProperty({ required: false, nullable: true, example: 'Suresh Mehta' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  referredByName?: string | null;

  @ApiProperty({ required: false, nullable: true, example: 'suresh.mehta@example.com' })
  @IsOptional()
  @IsEmail()
  referredByEmail?: string | null;

  @ApiProperty({ required: false, nullable: true, example: '+919876500000' })
  @IsOptional()
  @Matches(PHONE, { message: 'referredByPhone must be a valid phone number' })
  referredByPhone?: string | null;
}
