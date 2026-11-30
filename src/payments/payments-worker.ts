import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Worker } from 'bullmq';
import { queuePrefix } from '../auth/email-queue';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { PaymentProcessor } from './payment-processor.service';
import { PAYMENTS_QUEUE_NAME, PaymentJobData } from './payments-queue';

@Injectable()
export class PaymentsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentsWorker.name);
  private worker?: Worker<PaymentJobData>;

  constructor(
    private readonly environmentService: EnvironmentService,
    private readonly processor: PaymentProcessor,
  ) {}

  onModuleInit(): void {
    if (this.environmentService.get('NODE_ENV') === 'test') {
      return;
    }
    this.worker = new Worker(
      PAYMENTS_QUEUE_NAME,
      (job) => this.processor.handleEvent(job.data.eventId),
      {
        connection: {
          url: this.environmentService.getOrThrow('REDIS_URL'),
          maxRetriesPerRequest: null,
        },
        prefix: queuePrefix(this.environmentService),
        concurrency: 5,
      },
    );
    this.worker.on('failed', (job, error) => {
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        this.logger.error(
          `Evento de webhook ${job.data.eventId} falhou após ${job.attemptsMade} tentativas: ${error.message}`,
        );
      }
    });
    this.worker.on('error', (error) => {
      this.logger.error(`Falha no worker de pagamentos: ${error.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }
}
