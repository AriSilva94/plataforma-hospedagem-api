import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { queuePrefix } from '../auth/email-queue';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

export const NOTIFICATIONS_QUEUE_NAME = 'notifications';

export type NotificationJobData = { notificationId: string };

@Injectable()
export class NotificationsQueue implements OnModuleDestroy {
  private readonly logger = new Logger(NotificationsQueue.name);
  private readonly queue: Queue<NotificationJobData>;

  constructor(environmentService: EnvironmentService) {
    this.queue = new Queue(NOTIFICATIONS_QUEUE_NAME, {
      connection: {
        url: environmentService.getOrThrow('REDIS_URL'),
        enableOfflineQueue: false,
      },
      prefix: queuePrefix(environmentService),
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: { age: 24 * 60 * 60, count: 1000 },
      },
    });
    this.queue.on('error', (error) => {
      this.logger.error(`Falha na fila de notificações: ${error.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }

  async enqueue(notificationId: string): Promise<void> {
    try {
      await this.queue.add(
        'send-email',
        { notificationId },
        { jobId: notificationId },
      );
    } catch (error) {
      this.logger.error(
        `Falha ao enfileirar e-mail da notificação ${notificationId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
