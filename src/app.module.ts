import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { UserIntegrationModule } from './modules/user-integration/user-integration.module';
import { LeadIngestionModule } from './modules/lead-ingestion/lead-ingestion.module';
import { EmployeeManagementModule } from './modules/employee-management/employee-management.module';
import { PlatformIntegrationModule } from './modules/platform_IntegrationModule/platform-integration.module';
import { LeadAllocationAdminModule } from './modules/lead-allocation-admin/lead-allocation-admin.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
    ScheduleModule.forRoot(),
    PrismaModule,
    UserIntegrationModule,
    LeadIngestionModule,
    PlatformIntegrationModule,
    EmployeeManagementModule,
    LeadAllocationAdminModule,
  ],
})
export class AppModule {}
