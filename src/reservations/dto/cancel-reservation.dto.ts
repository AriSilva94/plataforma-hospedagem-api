import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from '../../common/transforms';

export const MAX_CANCEL_REASON_LENGTH = 500;
const MIN_OWNER_CANCEL_REASON_LENGTH = 3;

export class GuestCancelReservationDto {
  @Trim()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CANCEL_REASON_LENGTH)
  reason?: string;
}

export class OwnerCancelReservationDto {
  @Trim()
  @IsString()
  @MinLength(MIN_OWNER_CANCEL_REASON_LENGTH)
  @MaxLength(MAX_CANCEL_REASON_LENGTH)
  reason!: string;
}
