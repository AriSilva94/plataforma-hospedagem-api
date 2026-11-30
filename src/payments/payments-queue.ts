import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { queuePrefix } from '../auth/email-queue';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

export const PAYMENTS_QUEUE_NAME = 'payments';
export const ASAAS_EVENT_JOB = 'asaas-event';

export type PaymentJobData = { eventId: string };

@Injectable()
export class PaymentsQueue implements OnModuleDestroy {
  private readonly logger = new Logger(PaymentsQueue.name);
  private readonly queue: Queue<PaymentJobData>;

  constructor(environmentService: EnvironmentService) {
    this.queue = new Queue(PAYMENTS_QUEUE_NAME, {
      connection: {
        url: environmentService.getOrThrow('REDIS_URL'),
        enableOfflineQueue: false,
      },
      prefix: queuePrefix(environmentService),
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 60000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
    this.queue.on('error', (error) => {
      this.logger.error(`Falha na fila de pagamentos: ${error.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }

  async enqueue(eventId: string): Promise<void> {
    try {
      await this.queue.add(ASAAS_EVENT_JOB, { eventId }, { jobId: eventId });
    } catch (error) {
      this.logger.error(
        `Falha ao enfileirar o evento de webhook ${eventId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
}
