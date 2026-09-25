import { Module } from '@nestjs/common';
import { LeadsController } from './controllers/leads.controller';
import { LeadsWebhookController } from './controllers/leads-webhook.controller';
import { LeadsService } from './services/leads.service';
import { LeadAllocationService } from './services/lead-allocation.service';
import { LeadsWebhookService } from './services/leads-webhook.service';
import { LeadDedupService } from './services/lead-dedup.service';
import { LeadNotificationsService } from './services/lead-notifications.service';

@Module({
  controllers: [LeadsController, LeadsWebhookController],
  providers: [LeadsService, LeadAllocationService, LeadsWebhookService, LeadDedupService, LeadNotificationsService],
  exports: [LeadsService, LeadAllocationService, LeadsWebhookService, LeadDedupService, LeadNotificationsService],
})
export class LeadIngestionModule {}
