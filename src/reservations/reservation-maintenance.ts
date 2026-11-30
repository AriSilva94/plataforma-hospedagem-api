import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { queuePrefix } from '../auth/email-queue';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { ReservationsService } from './reservations.service';

export const RESERVATION_MAINTENANCE_QUEUE_NAME = 'reservation-maintenance';
const TICK_SCHEDULER_ID = 'tick';
const TICK_EVERY_MS = 60000;

@Injectable()
export class ReservationMaintenance implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReservationMaintenance.name);
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly environmentService: EnvironmentService,
    private readonly reservations: ReservationsService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.environmentService.get('NODE_ENV') === 'test') {
      return;
    }
    const prefix = queuePrefix(this.environmentService);
    const url = this.environmentService.getOrThrow('REDIS_URL');

    this.queue = new Queue(RESERVATION_MAINTENANCE_QUEUE_NAME, {
      connection: { url, enableOfflineQueue: false },
      prefix,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
    });
    this.queue.on('error', (error) => {
      this.logger.error(
        `Falha na fila de manutenção de reservas: ${error.message}`,
      );
    });
    try {
      await this.queue.upsertJobScheduler(TICK_SCHEDULER_ID, {
        every: TICK_EVERY_MS,
      });
    } catch (error) {
      this.logger.error(
        `Falha ao registrar o agendamento da manutenção de reservas: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    this.worker = new Worker(
      RESERVATION_MAINTENANCE_QUEUE_NAME,
      () => this.reservations.runMaintenance(),
      {
        connection: { url, maxRetriesPerRequest: null },
        prefix,
        concurrency: 1,
      },
    );
    this.worker.on('failed', (_job, error) => {
      this.logger.error(`Manutenção de reservas falhou: ${error.message}`);
    });
    this.worker.on('error', (error) => {
      this.logger.error(
        `Falha no worker de manutenção de reservas: ${error.message}`,
      );
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
