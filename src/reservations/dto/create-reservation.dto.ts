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
  @Max(20)
  guests!: number;
}
