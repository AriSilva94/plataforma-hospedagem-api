import { Prisma, ReservationStatus } from '../generated/prisma/client';
import { MediaService } from '../media/media.service';
import { coverMedia } from '../rooms/public-room-card';
import { nightsBetween } from './reservation-rules';

export const reservationSelect = {
  id: true,
  status: true,
  checkIn: true,
  checkOut: true,
  guests: true,
  nightlyPriceCents: true,
  totalCents: true,
  holdExpiresAt: true,
  pixPayload: true,
  pixEncodedImage: true,
  cancelledBy: true,
  cancelReason: true,
  createdAt: true,
  guestProfile: { select: { userId: true } },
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

export type ReservationRow = Prisma.ReservationGetPayload<{
  select: typeof reservationSelect;
}>;

const toIsoDate = (value: Date): string => value.toISOString().slice(0, 10);

export function toReservationResponse(
  mediaService: MediaService,
  reservation: ReservationRow,
  viewerUserId: string,
) {
  const { room } = reservation;
  const checkIn = toIsoDate(reservation.checkIn);
  const checkOut = toIsoDate(reservation.checkOut);
  const showPix =
    reservation.guestProfile.userId === viewerUserId &&
    reservation.status === ReservationStatus.AWAITING_PAYMENT &&
    reservation.pixPayload !== null &&
    reservation.pixEncodedImage !== null;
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
    pix: showPix
      ? {
          payload: reservation.pixPayload,
          encodedImage: reservation.pixEncodedImage,
        }
      : null,
    room: {
      id: room.id,
      title: room.title,
      propertyId: room.property.id,
      propertyTitle: room.property.title,
      city: room.property.city,
      state: room.property.state,
      coverUrl: mediaService.cover(room.media, room.property.media).coverUrl,
    },
    cancelledBy: reservation.cancelledBy,
    cancelReason: reservation.cancelReason,
    createdAt: reservation.createdAt,
  };
}
