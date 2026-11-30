import { Injectable } from '@nestjs/common';
import { NotificationType, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { notificationAudience } from './notification-audience';
import { notificationMessage } from './notification-emails';
import { NotificationsQueue } from './notifications-queue';

const LIST_LIMIT = 20;

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: NotificationsQueue,
  ) {}

  async notify(
    tx: Prisma.TransactionClient,
    items: { userId: string; type: NotificationType; reservationId: string }[],
  ): Promise<string[]> {
    const created = await Promise.all(
      items.map((data) =>
        tx.notification.create({ data, select: { id: true } }),
      ),
    );
    return created.map(({ id }) => id);
  }

  async dispatch(ids: string[]): Promise<void> {
    await Promise.all(ids.map((id) => this.queue.enqueue(id)));
  }

  async list(userId: string) {
    const [unread, rows] = await Promise.all([
      this.prisma.notification.count({ where: { userId, readAt: null } }),
      this.prisma.notification.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: LIST_LIMIT,
        include: {
          reservation: {
            select: {
              checkIn: true,
              checkOut: true,
              guestProfile: { select: { userId: true } },
              room: { select: { title: true } },
            },
          },
        },
      }),
    ]);

    return {
      unread,
      items: rows.map(({ reservation, ...notification }) => ({
        id: notification.id,
        type: notification.type,
        reservationId: notification.reservationId,
        readAt: notification.readAt,
        audience: notificationAudience(
          notification.type,
          userId,
          reservation?.guestProfile.userId,
        ),
        createdAt: notification.createdAt,
        message: notificationMessage(notification.type, {
          roomTitle: reservation?.room.title ?? '',
          checkIn: reservation?.checkIn ?? notification.createdAt,
          checkOut: reservation?.checkOut ?? notification.createdAt,
        }),
      })),
    };
  }

  async markAllRead(userId: string): Promise<void> {
    await this.prisma.notification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: new Date() },
    });
  }
}
