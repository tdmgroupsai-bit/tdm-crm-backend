import { Module } from '@nestjs/common';
import { LeadsController } from './controllers/leads.controller';
import { LeadsService } from './services/leads.service';
import { LeadAllocationService } from './services/lead-allocation.service';

@Module({
  controllers: [LeadsController],
  providers: [LeadsService, LeadAllocationService],
  exports: [LeadsService, LeadAllocationService],
})
export class LeadIngestionModule {}
