import { Module } from '@nestjs/common';
import { LeadsController } from './controllers/leads.controller';
import { LeadsWebhookController } from './controllers/leads-webhook.controller';
import { LeadsService } from './services/leads.service';
import { LeadAllocationService } from './services/lead-allocation.service';
import { LeadsWebhookService } from './services/leads-webhook.service';

@Module({
  controllers: [LeadsController, LeadsWebhookController],
  providers: [LeadsService, LeadAllocationService, LeadsWebhookService],
  exports: [LeadsService, LeadAllocationService, LeadsWebhookService],
})
export class LeadIngestionModule {}
