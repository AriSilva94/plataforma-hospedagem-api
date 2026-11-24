import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import { queuePrefix } from '../auth/email-queue';
import { EmailService } from '../auth/email.service';
import { UserStatus } from '../generated/prisma/client';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { notificationEmail } from './notification-emails';
import {
  NOTIFICATIONS_QUEUE_NAME,
  NotificationJobData,
} from './notifications-queue';

@Injectable()
export class NotificationsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsWorker.name);
  private worker?: Worker<NotificationJobData>;

  constructor(
    private readonly environmentService: EnvironmentService,
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker(
      NOTIFICATIONS_QUEUE_NAME,
      (job) => this.process(job),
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
          `E-mail de notificação (job ${job.id}) descartado após ${job.attemptsMade} tentativas: ${error.message}`,
        );
      }
    });
    this.worker.on('error', (error) => {
      this.logger.error(`Falha no worker de notificações: ${error.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
  }

  private async process(job: Job<NotificationJobData>): Promise<void> {
    const notification = await this.prisma.notification.findUnique({
      where: { id: job.data.notificationId },
      include: {
        user: { select: { email: true, status: true } },
        reservation: {
          select: {
            checkIn: true,
            checkOut: true,
            room: { select: { title: true } },
          },
        },
      },
    });
    if (
      !notification?.reservation ||
      notification.user.status !== UserStatus.ACTIVE
    ) {
      return;
    }

    await this.emailService.sendMessage(
      notification.user.email,
      notificationEmail(notification.type, {
        roomTitle: notification.reservation.room.title,
        checkIn: notification.reservation.checkIn,
        checkOut: notification.reservation.checkOut,
      }),
    );
  }
}
