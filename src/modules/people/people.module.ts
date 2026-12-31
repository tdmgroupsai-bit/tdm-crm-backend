import { Module } from '@nestjs/common';
import { LeadIngestionModule } from '../lead-ingestion/lead-ingestion.module';
import { PeopleController } from './controllers/people.controller';
import { RegionsController } from './controllers/regions.controller';
import { ApprovalsController } from './controllers/approvals.controller';
import { SystemAdminsController } from './controllers/system-admins.controller';
import { PeopleService } from './services/people.service';
import { RegionsService } from './services/regions.service';
import { ApprovalsService } from './services/approvals.service';
import { TeamNotifierService } from './services/team-notifier.service';
import { TerritoryService } from './services/territory.service';
import { LeadRedistributionService } from './services/lead-redistribution.service';

/**
 * The designation hierarchy: people (add, edit, move, deactivate), the org
 * chart, regions and segments, approvals (designation changes and lead
 * takeovers) and system admins. See docs/designations-and-access-plan.md.
 */
@Module({
  imports: [LeadIngestionModule],
  controllers: [PeopleController, RegionsController, ApprovalsController, SystemAdminsController],
  providers: [PeopleService, RegionsService, ApprovalsService, TeamNotifierService, TerritoryService, LeadRedistributionService],
  exports: [PeopleService, TeamNotifierService, TerritoryService, LeadRedistributionService],
})
export class PeopleModule {}
