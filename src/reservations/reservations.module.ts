import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MediaModule } from '../media/media.module';
import { AsaasModule } from '../payments/asaas.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReservationMaintenance } from './reservation-maintenance';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from './reservations.service';

@Module({
  imports: [AuthModule, MediaModule, AsaasModule, NotificationsModule],
  controllers: [ReservationsController],
  providers: [ReservationsService, ReservationMaintenance],
  exports: [ReservationsService],
})
export class ReservationsModule {}
