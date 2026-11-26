import { ApiProperty } from '@nestjs/swagger';
import { OtherProjectIds } from './other-project-ids.decorator';
import { ArrayMaxSize, IsArray, IsEmail, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class CreateLeadManualDto {
  @ApiProperty({ example: 'Ravi Kumar' })
  @IsNotEmpty()
  @IsString()
  fullName!: string;

  @ApiProperty({ example: '+919876543210' })
  @IsNotEmpty()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone!: string;

  @ApiProperty({ required: false, type: [String], example: ['9123456789'], description: 'Other numbers of the same person' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @Matches(/^\+?[0-9]{7,15}$/, { each: true, message: 'each alternate phone must be a valid phone number' })
  alternatePhones?: string[];

  @ApiProperty({ required: false, example: 'ravi.kumar@example.com' })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiProperty({ required: false, example: '3BHK Apartment in Bandra' })
  @IsOptional()
  @IsString()
  propertyInterest?: string;

  @ApiProperty({
    required: false,
    description:
      'Project this lead is interested in. Drives project-wise auto-allocation when the organization uses PROJECT_WISE mode.',
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @OtherProjectIds()
  otherProjectIds?: string[];

  @ApiProperty({
    required: false,
    description: 'Optionally assign the lead to a specific user at creation time',
  })
  @IsOptional()
  @IsString()
  assignedToId?: string;

  @ApiProperty({ required: false, example: 'Suresh Mehta', description: 'Name of the person who referred this lead in' })
  @IsOptional()
  @IsString()
  referredByName?: string;

  @ApiProperty({ required: false, example: 'suresh.mehta@example.com' })
  @IsOptional()
  @IsEmail()
  referredByEmail?: string;

  @ApiProperty({ required: false, example: '+919876500000' })
  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'referredByPhone must be a valid phone number' })
  referredByPhone?: string;
}
