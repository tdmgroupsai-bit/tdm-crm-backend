import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class CreateLeadManualDto {
  @ApiProperty({ example: 'Ravi Kumar' })
  @IsNotEmpty()
  @IsString()
  fullName!: string;

  @ApiProperty({ example: '+919876543210' })
  @IsNotEmpty()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone!: string;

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

  @ApiProperty({
    required: false,
    description: 'Optionally assign the lead to a specific user at creation time',
  })
  @IsOptional()
  @IsString()
  assignedToId?: string;
}
