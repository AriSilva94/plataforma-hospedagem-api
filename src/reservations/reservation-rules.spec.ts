import { availabilityWindowEnd } from '../availability/availability-rules';
import { ReservationStatus } from '../generated/prisma/client';
import {
  canGuestCancel,
  canOwnerCancel,
  HOLDING_STATUSES,
  holdExpiresAt,
  holdReleaseAt,
  holdReleaseCutoff,
  nightsBetween,
  stayRejection,
} from './reservation-rules';

const open = { blockedWeekdays: [], blockedDates: [] };
const base = {
  checkIn: '2026-12-10',
  checkOut: '2026-12-12',
  today: '2026-12-01',
  availability: open,
  occupiedNights: new Set<string>(),
};

describe('reservation-rules', () => {
  it('lists the nights of [checkIn, checkOut)', () => {
    expect(nightsBetween('2026-12-10', '2026-12-12')).toEqual([
      '2026-12-10',
      '2026-12-11',
    ]);
  });

  it('crosses month boundaries', () => {
    expect(nightsBetween('2026-12-31', '2027-01-02')).toEqual([
      '2026-12-31',
      '2027-01-01',
    ]);
  });

  it('accepts a free stay', () => {
    expect(stayRejection(base)).toBeNull();
  });

  it('rejects invalid periods', () => {
    expect(stayRejection({ ...base, checkOut: '2026-12-10' })).toBe(
      'INVALID_PERIOD',
    );
    expect(stayRejection({ ...base, checkOut: '2026-12-09' })).toBe(
      'INVALID_PERIOD',
    );
  });

  it('rejects stays outside the window', () => {
    expect(stayRejection({ ...base, checkIn: '2026-11-30' })).toBe(
      'OUTSIDE_WINDOW',
    );
    expect(stayRejection({ ...base, checkOut: '2027-12-02' })).toBe(
      'OUTSIDE_WINDOW',
    );
  });

  it('accepts checkIn on today', () => {
    expect(stayRejection({ ...base, checkIn: '2026-12-01' })).toBeNull();
  });

  it('accepts checkOut on the window end', () => {
    expect(
      stayRejection({
        ...base,
        checkIn: '2027-11-30',
        checkOut: availabilityWindowEnd('2026-12-01'),
      }),
    ).toBeNull();
  });

  it('rejects owner blocks inclusively on checkout day', () => {
    expect(
      stayRejection({
        ...base,
        availability: { blockedWeekdays: [], blockedDates: ['2026-12-12'] },
      }),
    ).toBe('BLOCKED');
  });

  it('rejects occupied nights', () => {
    expect(
      stayRejection({ ...base, occupiedNights: new Set(['2026-12-11']) }),
    ).toBe('OCCUPIED');
  });

  it('allows checkout on the first day of another occupation', () => {
    expect(
      stayRejection({ ...base, occupiedNights: new Set(['2026-12-12']) }),
    ).toBeNull();
  });

  it('computes hold times', () => {
    const expires = holdExpiresAt(new Date('2026-12-01T12:00:00Z'));
    expect(expires.toISOString()).toBe('2026-12-01T12:30:00.000Z');
    expect(holdReleaseAt(expires).toISOString()).toBe(
      '2026-12-01T12:35:00.000Z',
    );
  });

  it('derives the release cutoff consistently with holdReleaseAt', () => {
    const now = new Date('2026-12-01T12:20:00Z');
    const cutoff = holdReleaseCutoff(now);

    expect(cutoff.toISOString()).toBe('2026-12-01T12:15:00.000Z');
    [4, 5, 6].forEach((minutesAgo) => {
      const expires = new Date(now.getTime() - minutesAgo * 60 * 1000);
      expect(expires <= cutoff).toBe(holdReleaseAt(expires) <= now);
    });
  });

  it('lists holding statuses', () => {
    expect(HOLDING_STATUSES).toEqual([
      ReservationStatus.AWAITING_PAYMENT,
      ReservationStatus.CONFIRMED,
      ReservationStatus.CHECKED_IN,
    ]);
  });

  it('limits who can cancel', () => {
    const allowed = (fn: (s: ReservationStatus) => boolean) =>
      Object.values(ReservationStatus).filter(fn);
    expect(allowed(canGuestCancel)).toEqual([
      ReservationStatus.AWAITING_PAYMENT,
      ReservationStatus.CONFIRMED,
    ]);
    expect(allowed(canOwnerCancel)).toEqual([ReservationStatus.CONFIRMED]);
  });
});
