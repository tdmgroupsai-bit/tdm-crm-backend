import { Module } from '@nestjs/common';
import { CallsController, LeadCallsController } from './controllers/calls.controller';
import { CallsService } from './services/calls.service';
import { CallRecordingStorageService } from './services/call-recording-storage.service';

@Module({
  controllers: [CallsController, LeadCallsController],
  providers: [CallsService, CallRecordingStorageService],
})
export class CallTrackingModule {}
