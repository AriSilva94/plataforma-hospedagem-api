import { NotificationType } from '../generated/prisma/client';

export const NotificationAudience = {
  GUEST: 'GUEST',
  OWNER: 'OWNER',
} as const;

export type NotificationAudience =
  (typeof NotificationAudience)[keyof typeof NotificationAudience];

export function notificationAudience(
  type: NotificationType,
  userId: string,
  guestUserId: string | undefined,
): NotificationAudience {
  switch (type) {
    case NotificationType.RESERVATION_RECEIVED:
      return NotificationAudience.OWNER;
    case NotificationType.RESERVATION_CANCELLED:
      return userId === guestUserId
        ? NotificationAudience.GUEST
        : NotificationAudience.OWNER;
    default:
      return NotificationAudience.GUEST;
  }
}
