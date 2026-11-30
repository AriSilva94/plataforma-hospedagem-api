import { IsEnum, IsOptional } from 'class-validator';
import { ReservationStatus } from '../../generated/prisma/client';

export class ListOwnerReservationsDto {
  @IsOptional()
  @IsEnum(ReservationStatus)
  status?: ReservationStatus;
}
