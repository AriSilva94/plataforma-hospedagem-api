import { Module } from '@nestjs/common';
import { MercadoPagoClient } from './mercado-pago.client';
import { OwnerPaymentsModule } from '../owner-payments/owner-payments.module';
import { MercadoPagoPaymentsClient } from './mercado-pago-payments.client';
import { ReservationPaymentsService } from './reservation-payments.service';

@Module({
  imports: [OwnerPaymentsModule],
  providers: [
    MercadoPagoClient,
    MercadoPagoPaymentsClient,
    ReservationPaymentsService,
  ],
  exports: [
    MercadoPagoClient,
    MercadoPagoPaymentsClient,
    ReservationPaymentsService,
  ],
})
export class MercadoPagoModule {}
