import { IsBoolean, IsOptional, IsString, Matches } from 'class-validator';

export class UpdateWhatsAppIntegrationDto {
  // Rotate the access token (e.g. it was regenerated in Meta Business
  // Manager). Re-validated live against Meta before being saved, same as on
  // initial connect — never trusted blindly.
  @IsOptional()
  @IsString()
  accessToken?: string;

  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, {
    message: 'displayPhoneNumber must be a valid phone number (digits, optional leading +)',
  })
  displayPhoneNumber?: string;

  @IsOptional()
  @IsString()
  businessManagerId?: string;

  @IsOptional()
  @IsString()
  businessName?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
