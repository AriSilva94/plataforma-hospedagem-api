import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MediaModule } from '../media/media.module';
import { AsaasModule } from '../payments/asaas.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OwnerReservationsController } from './owner-reservations.controller';
import { ReservationMaintenance } from './reservation-maintenance';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from './reservations.service';

@Module({
  imports: [AuthModule, MediaModule, AsaasModule, NotificationsModule],
  controllers: [ReservationsController, OwnerReservationsController],
  providers: [ReservationsService, ReservationMaintenance],
  exports: [ReservationsService],
})
export class ReservationsModule {}
