import { Module } from '@nestjs/common';
import { LeadsWebhookController } from '../controllers/leads-webhook.controller';
import { LeadsController } from './controllers/leads.controller';
import { PlatformIntegrationController } from './controllers/platform-integration.controller';
import { LeadsService } from './services/leads.service';
import { PlatformIntegrationService } from './services/platform-integration.service';

@Module({
  controllers: [
    LeadsWebhookController,
    LeadsController,
    PlatformIntegrationController,
  ],
  providers: [ LeadsService, PlatformIntegrationService],
  exports: [LeadsService, PlatformIntegrationService],
})
export class PlatformIntegrationModule {}