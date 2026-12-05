import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import { queuePrefix } from '../auth/email-queue';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

export const PAYMENTS_QUEUE_NAME = 'payments';
export const PAYMENT_EVENT_JOB = 'payment-event';
export const PAYMENT_RECOVERY_JOB = 'payment-recovery';

export type PaymentJobData = { eventId?: string };

@Injectable()
export class PaymentsQueue implements OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(PaymentsQueue.name);
  private readonly queue: Queue<PaymentJobData>;

  constructor(private readonly environmentService: EnvironmentService) {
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

  async onModuleInit(): Promise<void> {
    if (this.environmentService.get('NODE_ENV') === 'test') return;
    try {
      await this.queue.upsertJobScheduler(
        PAYMENT_RECOVERY_JOB,
        { every: 60000 },
        { name: PAYMENT_RECOVERY_JOB, data: {} },
      );
    } catch {
      this.logger.error(
        'Falha ao agendar recuperação de pagamentos; reinicie a API após restabelecer o Redis.',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }

  async enqueue(eventId: string): Promise<void> {
    try {
      await this.queue.add(PAYMENT_EVENT_JOB, { eventId }, { jobId: eventId });
    } catch (error) {
      this.logger.error(
        `Falha ao enfileirar o evento de webhook ${eventId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
}
