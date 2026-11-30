import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationsController } from './notifications.controller';
import { NotificationsQueue } from './notifications-queue';
import { NotificationsService } from './notifications.service';
import { NotificationsWorker } from './notifications-worker';

@Module({
  imports: [AuthModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationsQueue, NotificationsWorker],
  exports: [NotificationsService],
})
export class NotificationsModule {}
