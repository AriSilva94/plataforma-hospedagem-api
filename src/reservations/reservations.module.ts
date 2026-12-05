import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MediaModule } from '../media/media.module';
import { MercadoPagoModule } from '../payments/mercado-pago.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OwnerPaymentConnectionController } from './owner-payment-connection.controller';
import { OwnerReservationsController } from './owner-reservations.controller';
import { ReservationMaintenance } from './reservation-maintenance';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from './reservations.service';
import { OwnerPaymentsModule } from '../owner-payments/owner-payments.module';

@Module({
  imports: [
    AuthModule,
    MediaModule,
    MercadoPagoModule,
    NotificationsModule,
    OwnerPaymentsModule,
  ],
  controllers: [
    ReservationsController,
    OwnerReservationsController,
    OwnerPaymentConnectionController,
  ],
  providers: [ReservationsService, ReservationMaintenance],
  exports: [ReservationsService],
})
export class ReservationsModule {}
