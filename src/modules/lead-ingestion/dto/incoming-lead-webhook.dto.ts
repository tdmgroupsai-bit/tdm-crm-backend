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
// actionable and should be rejected. Validated leniently by
// LeadsWebhookService.parsePayload (not the global ValidationPipe):
// unknown fields are ignored and an invalid optional value is dropped,
// both kept in the lead's rawPayload.
export class IncomingLeadWebhookDto {
  // No longer in the format shared with RMs — the CRM assigns its own lead
  // id (leadNumber). Still read when a platform sends it, to dedupe its
  // webhook retries.
  @IsOptional()
  @IsString()
  sourceLeadId?: string;

  // Which platform this lead came from — stored as Lead.source. The sample
  // payload shared with each RM pre-fills their integration's code (e.g.
  // NINETYNINE_ACRES); common spellings like "99acres" or "Housing.com" are
  // accepted too (see resolveLeadSource). Missing or unrecognised values fall
  // back to the integration's own platform.
  @IsOptional()
  @IsString()
  leadSource?: string;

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

  // No longer in the format shared with RMs — the CRM stamps the arrival
  // time itself when this is omitted. Still accepted if a platform sends it.
  @IsOptional()
  @IsDateString()
  receivedAt?: string;
}
