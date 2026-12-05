import {
  PaymentStatus,
  Prisma,
  ReservationStatus,
} from '../generated/prisma/client';
import { MediaService } from '../media/media.service';
import { coverMedia } from '../rooms/public-room-card';
import { nightsBetween } from './reservation-rules';

const reservationFieldsSelect = {
  id: true,
  status: true,
  checkIn: true,
  checkOut: true,
  guests: true,
  nightlyPriceCents: true,
  totalCents: true,
  holdExpiresAt: true,
  cancelledBy: true,
  cancelReason: true,
  createdAt: true,
  room: {
    select: {
      id: true,
      title: true,
      media: coverMedia,
      property: {
        select: {
          id: true,
          title: true,
          city: true,
          state: true,
          media: coverMedia,
        },
      },
    },
  },
} satisfies Prisma.ReservationSelect;

export const reservationSelect = {
  ...reservationFieldsSelect,
  pixPayload: true,
  pixEncodedImage: true,
  guestProfile: { select: { userId: true } },
} satisfies Prisma.ReservationSelect;

export type ReservationRow = Prisma.ReservationGetPayload<{
  select: typeof reservationSelect;
}>;

const toIsoDate = (value: Date): string => value.toISOString().slice(0, 10);

type ReservationFieldsRow = Prisma.ReservationGetPayload<{
  select: typeof reservationFieldsSelect;
}>;

function toReservationFields(
  mediaService: MediaService,
  reservation: ReservationFieldsRow,
) {
  const { room } = reservation;
  const checkIn = toIsoDate(reservation.checkIn);
  const checkOut = toIsoDate(reservation.checkOut);
  return {
    id: reservation.id,
    status: reservation.status,
    checkIn,
    checkOut,
    guests: reservation.guests,
    nights: nightsBetween(checkIn, checkOut).length,
    nightlyPriceCents: reservation.nightlyPriceCents,
    totalCents: reservation.totalCents,
    holdExpiresAt: reservation.holdExpiresAt,
    room: {
      id: room.id,
      title: room.title,
      propertyId: room.property.id,
      propertyTitle: room.property.title,
      city: room.property.city,
      state: room.property.state,
      ...mediaService.cover(room.media, room.property.media),
    },
    cancelledBy: reservation.cancelledBy,
    cancelReason: reservation.cancelReason,
    createdAt: reservation.createdAt,
  };
}

export function toReservationResponse(
  mediaService: MediaService,
  reservation: ReservationRow,
  viewerUserId: string,
) {
  const showPix =
    reservation.guestProfile.userId === viewerUserId &&
    reservation.status === ReservationStatus.AWAITING_PAYMENT &&
    reservation.pixPayload !== null;
  return {
    ...toReservationFields(mediaService, reservation),
    pix: showPix
      ? {
          payload: reservation.pixPayload,
          encodedImage: reservation.pixEncodedImage,
        }
      : null,
  };
}

export const ownerReservationSelect = {
  ...reservationFieldsSelect,
  guestProfile: { select: { user: { select: { name: true } } } },
  payments: {
    where: { status: PaymentStatus.RECEIVED },
    select: { netReceivedCents: true },
    take: 1,
  },
} satisfies Prisma.ReservationSelect;

export function toOwnerReservationResponse(
  mediaService: MediaService,
  {
    guestProfile,
    payments,
    ...reservation
  }: Prisma.ReservationGetPayload<{
    select: typeof ownerReservationSelect;
  }>,
) {
  return {
    ...toReservationFields(mediaService, reservation),
    guest: { name: guestProfile.user.name },
    netReceivedCents: payments[0]?.netReceivedCents ?? null,
  };
}
