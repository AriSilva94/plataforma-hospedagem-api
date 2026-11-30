import { MAX_ROOM_CAPACITY } from '../../rooms/room-catalog';
import { IsInt, IsString, IsUUID, Matches, Max, Min } from 'class-validator';

export class CreateReservationDto {
  @IsUUID()
  roomId!: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  checkIn!: string;

  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  checkOut!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_ROOM_CAPACITY)
  guests!: number;
}
