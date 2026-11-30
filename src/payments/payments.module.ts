import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReservationsModule } from '../reservations/reservations.module';
import { AsaasWebhookController } from './asaas-webhook.controller';
import { AsaasModule } from './asaas.module';
import { PaymentProcessor } from './payment-processor.service';
import { PaymentsQueue } from './payments-queue';
import { PaymentsWorker } from './payments-worker';

@Module({
  imports: [AsaasModule, ReservationsModule, NotificationsModule],
  controllers: [AsaasWebhookController],
  providers: [PaymentProcessor, PaymentsQueue, PaymentsWorker],
})
export class PaymentsModule {}
