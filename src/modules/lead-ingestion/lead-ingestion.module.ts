import { Module } from '@nestjs/common';
import { LeadsController } from './controllers/leads.controller';
import { LeadsWebhookController } from './controllers/leads-webhook.controller';
import { LeadsService } from './services/leads.service';
import { LeadAllocationService } from './services/lead-allocation.service';
import { LeadsWebhookService } from './services/leads-webhook.service';
import { LeadDedupService } from './services/lead-dedup.service';
import { LeadNotificationsService } from './services/lead-notifications.service';
import { LeadProjectMatcherService } from './services/lead-project-matcher.service';
import { LeadImportService } from './services/lead-import.service';
import { LeadImportStorageService } from './services/lead-import-storage.service';
import { LeadSiteVisitsService } from './services/lead-site-visits.service';
import { SiteVisitPhotoStorageService } from './services/site-visit-photo-storage.service';
import { LeadAutoTasksService } from './services/lead-auto-tasks.service';

@Module({
  controllers: [LeadsController, LeadsWebhookController],
  providers: [
    LeadsService,
    LeadAllocationService,
    LeadsWebhookService,
    LeadDedupService,
    LeadNotificationsService,
    LeadProjectMatcherService,
    LeadImportService,
    LeadImportStorageService,
    LeadSiteVisitsService,
    SiteVisitPhotoStorageService,
    LeadAutoTasksService,
  ],
  exports: [LeadsService, LeadAllocationService, LeadsWebhookService, LeadDedupService, LeadNotificationsService, LeadAutoTasksService],
})
export class LeadIngestionModule {}
