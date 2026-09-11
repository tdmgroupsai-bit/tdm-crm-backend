import {
  IsDateString,
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

// This is the exact shape handed to every RM as "the format we need."
// Only fullName and phone are required — a lead missing everything
// else is still worth saving; a lead missing name/phone is not
// actionable and should be rejected.
export class IncomingLeadWebhookDto {
  @IsOptional()
  @IsString()
  sourceLeadId?: string;

  @IsNotEmpty({ message: 'fullName is required' })
  @IsString()
  fullName!: string;

  @IsNotEmpty({ message: 'phone is required' })
  @IsString()
  phone!: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  projectName?: string;

  @IsOptional()
  @IsString()
  propertyInterest?: string;

  @IsOptional()
  @IsString()
  unitType?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  budgetMin?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  budgetMax?: number;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  message?: string;

  // When the platform says the enquiry happened. Falls back to
  // server-side createdAt if omitted.
  @IsOptional()
  @IsDateString()
  receivedAt?: string;
}
