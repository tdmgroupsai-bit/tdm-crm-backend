import { PartialType } from '@nestjs/mapped-types';
import { IsBoolean, IsObject, IsOptional } from 'class-validator';
import { CreatePlatformIntegrationDto } from './create-platform-integration.dto';

export class UpdatePlatformIntegrationDto extends PartialType(
  CreatePlatformIntegrationDto,
) {
  // Toggle off if a platform stops sending leads / integration is paused
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  // Per-platform key mapping, e.g. { "fullName": "customer_name", "phone": "mobile" }
  // Used only if a specific RM's payload shape doesn't match our standard format.
  @IsOptional()
  @IsObject()
  fieldMapping?: Record<string, string>;
}
