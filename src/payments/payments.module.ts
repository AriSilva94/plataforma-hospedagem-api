import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReservationsModule } from '../reservations/reservations.module';
import { MercadoPagoWebhookController } from './mercado-pago-webhook.controller';
import { MercadoPagoModule } from './mercado-pago.module';
import { PaymentProcessor } from './payment-processor.service';
import { PaymentsQueue } from './payments-queue';
import { PaymentsWorker } from './payments-worker';
import { PaymentRecoveryService } from './payment-recovery.service';

@Module({
  imports: [MercadoPagoModule, ReservationsModule, NotificationsModule],
  controllers: [MercadoPagoWebhookController],
  providers: [
    PaymentProcessor,
    PaymentsQueue,
    PaymentsWorker,
    PaymentRecoveryService,
  ],
})
export class PaymentsModule {}
