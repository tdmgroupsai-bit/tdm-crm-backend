import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { UserDeletionModule } from './common/services/user-deletion.module';
import { AuthTokensModule } from './common/auth/auth-tokens.module';
import { AccessModule } from './common/access/access.module';
import { HealthModule } from './common/health/health.module';
import { UserIntegrationModule } from './modules/user-integration/user-integration.module';
import { LeadIngestionModule } from './modules/lead-ingestion/lead-ingestion.module';
import { EmployeeManagementModule } from './modules/employee-management/employee-management.module';
import { PlatformIntegrationModule } from './modules/platform_IntegrationModule/platform-integration.module';
import { LeadAllocationAdminModule } from './modules/lead-allocation-admin/lead-allocation-admin.module';
import { WhatsAppIntegrationModule } from './modules/whatsapp-integration/whatsapp-integration.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { MailModule } from './modules/mail/mail.module';
import { VerificationModule } from './modules/verification/verification.module';
import { CallTrackingModule } from './modules/call-tracking/call-tracking.module';
import { PeopleModule } from './modules/people/people.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthTokensModule,
    AccessModule,
    HealthModule,
    UserDeletionModule,
    MailModule,
    VerificationModule,
    UserIntegrationModule,
    LeadIngestionModule,
    PlatformIntegrationModule,
    EmployeeManagementModule,
    LeadAllocationAdminModule,
    WhatsAppIntegrationModule,
    TasksModule,
    NotificationsModule,
    CallTrackingModule,
    PeopleModule,
  ],
})
export class AppModule {}
