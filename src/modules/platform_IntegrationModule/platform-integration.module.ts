import { Module } from '@nestjs/common';
import { PlatformIntegrationController } from './controllers/platform-integration.controller';
import { LeadsService } from './services/leads.service';
import { PlatformIntegrationService } from './services/platform-integration.service';

@Module({
  controllers: [
    PlatformIntegrationController,
  ],
  providers: [ LeadsService, PlatformIntegrationService],
  exports: [LeadsService, PlatformIntegrationService],
})
export class PlatformIntegrationModule {}