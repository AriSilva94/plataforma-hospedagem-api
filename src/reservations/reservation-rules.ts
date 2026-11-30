import {
  availabilityWindowEnd,
  DAY_IN_MS,
  fromUtcMs,
  isDateBlocked,
  RoomAvailability,
  toUtcMs,
} from '../availability/availability-rules';
import { ReservationStatus } from '../generated/prisma/client';

export const HOLD_MINUTES = 15;
export const HOLD_GRACE_MINUTES = 5;
export const MAX_EXPIRED_HOLDS_PER_DAY = 5;

export const HOLDING_STATUSES: ReservationStatus[] = [
  ReservationStatus.AWAITING_PAYMENT,
  ReservationStatus.CONFIRMED,
  ReservationStatus.CHECKED_IN,
];

export const RESERVED_STATUSES: ReservationStatus[] = [
  ReservationStatus.CONFIRMED,
  ReservationStatus.CHECKED_IN,
];

export type StayRejection =
  'INVALID_PERIOD' | 'OUTSIDE_WINDOW' | 'BLOCKED' | 'OCCUPIED';

const MINUTE_IN_MS = 60 * 1000;

const datesBetween = (
  start: string,
  end: string,
  includeEnd: boolean,
): string[] => {
  const dates: string[] = [];
  const endMs = toUtcMs(end);
  for (
    let ms = toUtcMs(start);
    includeEnd ? ms <= endMs : ms < endMs;
    ms += DAY_IN_MS
  ) {
    dates.push(fromUtcMs(ms));
  }
  return dates;
};

export const nightsBetween = (checkIn: string, checkOut: string): string[] =>
  datesBetween(checkIn, checkOut, false);

export const stayRejection = (input: {
  checkIn: string;
  checkOut: string;
  today: string;
  availability: RoomAvailability;
  occupiedNights: Set<string>;
}): StayRejection | null => {
  const { checkIn, checkOut, today, availability, occupiedNights } = input;
  if (checkOut <= checkIn) {
    return 'INVALID_PERIOD';
  }
  if (checkIn < today || checkOut > availabilityWindowEnd(today)) {
    return 'OUTSIDE_WINDOW';
  }
  if (
    datesBetween(checkIn, checkOut, true).some((date) =>
      isDateBlocked(date, availability),
    )
  ) {
    return 'BLOCKED';
  }
  if (nightsBetween(checkIn, checkOut).some((n) => occupiedNights.has(n))) {
    return 'OCCUPIED';
  }
  return null;
};

export const holdExpiresAt = (now: Date): Date =>
  new Date(now.getTime() + HOLD_MINUTES * MINUTE_IN_MS);

export const holdReleaseAt = (holdExpiresAt: Date): Date =>
  new Date(holdExpiresAt.getTime() + HOLD_GRACE_MINUTES * MINUTE_IN_MS);

export const holdReleaseCutoff = (now: Date): Date =>
  new Date(now.getTime() - HOLD_GRACE_MINUTES * MINUTE_IN_MS);

export const canGuestCancel = (status: ReservationStatus): boolean =>
  status === ReservationStatus.AWAITING_PAYMENT ||
  status === ReservationStatus.CONFIRMED;

export const canOwnerCancel = (status: ReservationStatus): boolean =>
  status === ReservationStatus.CONFIRMED;
