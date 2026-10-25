import { Module } from '@nestjs/common';
import { NotificationsController } from './controllers/notifications.controller';
import { NotificationsService } from './services/notifications.service';
import { PushService } from './services/push.service';
import { TaskEmailService } from './services/task-email.service';

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, PushService, TaskEmailService],
  exports: [NotificationsService, TaskEmailService],
})
export class NotificationsModule {}
