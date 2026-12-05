import { Injectable, Logger } from '@nestjs/common';
import {
  NotificationType,
  PaymentStatus,
  PaymentResource,
  Prisma,
  ReservationStatus,
  WebhookEventStatus,
} from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { listedRoomWhere } from '../properties/public-listing';
import {
  ReservationsService,
  isReservationOverlapError,
} from '../reservations/reservations.service';
import { isUUID } from 'class-validator';
import {
  MercadoPagoOrder,
  MercadoPagoOrderStatus,
  MercadoPagoOrderStatusDetail,
  MercadoPagoRequestError,
} from './mercado-pago.client';
import { RefundReason } from './payment-refund-reasons';
import { ReservationPaymentsService } from './reservation-payments.service';

export const MERCADO_PAGO_PROVIDER = 'MERCADO_PAGO';

const OrderAction = {
  PROCESSED: 'order.processed',
  REFUNDED: 'order.refunded',
} as const;

const ERROR_MAX_LENGTH = 500;
const FINISHED_STATUSES: WebhookEventStatus[] = [
  WebhookEventStatus.PROCESSED,
  WebhookEventStatus.IGNORED,
];

type Client = Prisma.TransactionClient;
type Decision = { refund: boolean; notificationIds: string[] };

const reservationSelect = {
  id: true,
  status: true,
  roomId: true,
  checkIn: true,
  checkOut: true,
  totalCents: true,
  guestProfile: { select: { userId: true } },
  room: {
    select: {
      property: { select: { ownerProfile: { select: { userId: true } } } },
    },
  },
} satisfies Prisma.ReservationSelect;

type LockedReservation = Prisma.ReservationGetPayload<{
  select: typeof reservationSelect;
}>;

const toIsoDate = (value: Date): string => value.toISOString().slice(0, 10);

const TRANSIENT_CLIENT_ERROR_STATUSES = [401, 403, 408, 429];

const isRefundRejection = (error: unknown): boolean =>
  error instanceof MercadoPagoRequestError &&
  error.status >= 400 &&
  error.status < 500 &&
  !TRANSIENT_CLIENT_ERROR_STATUSES.includes(error.status);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isPaid = (order: MercadoPagoOrder): boolean =>
  order.status === MercadoPagoOrderStatus.PROCESSED &&
  order.statusDetail === MercadoPagoOrderStatusDetail.ACCREDITED;

const toCents = (amount: string | null): number =>
  Math.round(Number(amount ?? 0) * 100);

@Injectable()
export class PaymentProcessor {
  private readonly logger = new Logger(PaymentProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mercadoPago: ReservationPaymentsService,
    private readonly reservations: ReservationsService,
    private readonly notifications: NotificationsService,
  ) {}

  async handleEvent(eventId: string): Promise<void> {
    const event = await this.prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { id: eventId },
    });
    if (FINISHED_STATUSES.includes(event.status)) {
      return;
    }
    try {
      const handled = event.externalPaymentId
        ? await this.apply(
            event.eventType,
            event.externalPaymentId,
            event.resourceType,
            event.sellerId ?? undefined,
          )
        : false;
      await this.prisma.processedWebhookEvent.update({
        where: { id: eventId },
        data: {
          status: handled
            ? WebhookEventStatus.PROCESSED
            : WebhookEventStatus.IGNORED,
          processedAt: new Date(),
          error: null,
        },
      });
    } catch (error) {
      await this.prisma.processedWebhookEvent.update({
        where: { id: eventId },
        data: {
          status: WebhookEventStatus.FAILED,
          error: errorMessage(error).slice(0, ERROR_MAX_LENGTH),
        },
      });
      throw error;
    }
  }

  private async apply(
    eventType: string,
    externalPaymentId: string,
    resourceType: PaymentResource,
    sellerId?: string,
  ): Promise<boolean> {
    if (resourceType === PaymentResource.PAYMENT) {
      if (!eventType.startsWith('payment.')) return false;
      const payment = await this.mercadoPago.getOrder(
        externalPaymentId,
        resourceType,
        sellerId,
      );
      if (payment.status === MercadoPagoOrderStatus.REFUNDED)
        return this.paymentRefunded(externalPaymentId, payment);
      return isPaid(payment)
        ? this.paymentReceived(externalPaymentId, payment)
        : false;
    }
    switch (eventType) {
      case OrderAction.PROCESSED:
        return this.paymentReceived(externalPaymentId);
      case OrderAction.REFUNDED:
        return this.paymentRefunded(externalPaymentId);
      default:
        return false;
    }
  }

  private async paymentReceived(
    externalPaymentId: string,
    verified?: MercadoPagoOrder,
  ): Promise<boolean> {
    const order =
      verified ?? (await this.mercadoPago.getOrder(externalPaymentId));
    if (!isPaid(order)) {
      this.logger.warn(
        `Evento de recebimento ignorado: order ${externalPaymentId} está ${order.status}/${order.statusDetail} no Mercado Pago.`,
      );
      return false;
    }
    const amountCents = toCents(order.totalPaidAmount);
    const reservation = await this.findReservation(order);

    if (!reservation) {
      await this.prisma.payment.upsert({
        where: { externalPaymentId },
        create: {
          externalPaymentId,
          amountCents,
          netReceivedCents: order.netReceivedCents ?? null,
          status: PaymentStatus.ORPHAN,
        },
        update: {},
      });
      this.logger.warn(
        `Pagamento ${externalPaymentId} sem reserva correspondente registrado como órfão.`,
      );
      return true;
    }

    const decision = await this.prisma.$transaction((tx) =>
      this.decide(
        tx,
        reservation.id,
        externalPaymentId,
        amountCents,
        order.netReceivedCents ?? null,
      ),
    );
    await this.notifications.dispatch(decision.notificationIds);
    if (decision.refund) {
      await this.requestRefund(externalPaymentId);
    }
    return true;
  }

  private async findReservation(
    order: MercadoPagoOrder,
  ): Promise<{ id: string } | null> {
    const byOrder = await this.prisma.reservation.findUnique({
      where: { paymentOrderId: order.id },
      select: { id: true },
    });
    if (
      byOrder ||
      !order.externalReference ||
      !isUUID(order.externalReference)
    ) {
      return byOrder;
    }
    return this.prisma.reservation.findUnique({
      where: { id: order.externalReference },
      select: { id: true },
    });
  }

  private async decide(
    tx: Client,
    reservationId: string,
    externalPaymentId: string,
    amountCents: number,
    netReceivedCents: number | null,
  ): Promise<Decision> {
    await tx.$queryRaw`
      SELECT id FROM reservations WHERE id = ${reservationId}::uuid FOR UPDATE`;
    const existing = await tx.payment.findUnique({
      where: { externalPaymentId },
      select: { status: true },
    });
    if (existing?.status === PaymentStatus.REFUND_REQUESTED) {
      return { refund: true, notificationIds: [] };
    }
    if (existing && existing.status !== PaymentStatus.ORPHAN) {
      return { refund: false, notificationIds: [] };
    }

    const reservation = await tx.reservation.findUniqueOrThrow({
      where: { id: reservationId },
      select: reservationSelect,
    });
    const refundReason = await this.confirmOrRefundReason(
      tx,
      reservation,
      amountCents,
    );
    const data = {
      reservationId,
      amountCents,
      netReceivedCents,
      status: refundReason
        ? PaymentStatus.REFUND_REQUESTED
        : PaymentStatus.RECEIVED,
      refundReason,
    };
    await tx.payment.upsert({
      where: { externalPaymentId },
      create: { externalPaymentId, ...data },
      update: data,
    });
    if (refundReason) {
      return { refund: true, notificationIds: [] };
    }

    const notificationIds = await this.notifications.notify(tx, [
      {
        userId: reservation.guestProfile.userId,
        type: NotificationType.RESERVATION_CONFIRMED,
        reservationId,
      },
      {
        userId: reservation.room.property.ownerProfile.userId,
        type: NotificationType.RESERVATION_RECEIVED,
        reservationId,
      },
    ]);
    return { refund: false, notificationIds };
  }

  private async confirmOrRefundReason(
    tx: Client,
    reservation: LockedReservation,
    amountCents: number,
  ): Promise<RefundReason | null> {
    if (amountCents !== reservation.totalCents) {
      return RefundReason.AMOUNT_MISMATCH;
    }
    switch (reservation.status) {
      case ReservationStatus.AWAITING_PAYMENT:
        await this.confirm(tx, reservation.id);
        return null;
      case ReservationStatus.EXPIRED:
        return this.confirmLatePayment(tx, reservation);
      case ReservationStatus.CANCELLED:
        return RefundReason.RESERVATION_CLOSED;
      case ReservationStatus.CONFIRMED:
      case ReservationStatus.CHECKED_IN:
      case ReservationStatus.CHECKED_OUT: {
        const received = await tx.payment.count({
          where: {
            reservationId: reservation.id,
            status: PaymentStatus.RECEIVED,
          },
        });
        return received > 0
          ? RefundReason.DUPLICATE_PAYMENT
          : RefundReason.RESERVATION_CLOSED;
      }
    }
  }

  private async confirmLatePayment(
    tx: Client,
    reservation: LockedReservation,
  ): Promise<RefundReason | null> {
    await tx.$queryRaw`
      SELECT id FROM rooms WHERE id = ${reservation.roomId}::uuid FOR UPDATE`;
    const listed = await tx.room.count({
      where: { id: reservation.roomId, ...listedRoomWhere },
    });
    if (listed === 0) {
      return RefundReason.ROOM_UNAVAILABLE;
    }
    const occupied = await this.reservations.occupiedNights(
      reservation.roomId,
      toIsoDate(reservation.checkIn),
      toIsoDate(reservation.checkOut),
      tx,
    );
    if (occupied.size > 0) {
      return RefundReason.DATES_TAKEN;
    }
    await tx.$executeRaw`SAVEPOINT confirm_late_payment`;
    try {
      await this.confirm(tx, reservation.id);
      return null;
    } catch (error) {
      if (!isReservationOverlapError(error)) {
        throw error;
      }
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT confirm_late_payment`;
      return RefundReason.DATES_TAKEN;
    }
  }

  private async confirm(tx: Client, reservationId: string): Promise<void> {
    await tx.reservation.update({
      where: { id: reservationId },
      data: { status: ReservationStatus.CONFIRMED, confirmedAt: new Date() },
    });
  }

  private async requestRefund(externalPaymentId: string): Promise<void> {
    try {
      await this.mercadoPago.refundOrder(externalPaymentId);
    } catch (error) {
      this.logger.error(
        `Falha ao solicitar o estorno do pagamento ${externalPaymentId}: ${errorMessage(error)}`,
      );
      if (!isRefundRejection(error)) {
        throw error;
      }
      await this.prisma.payment.updateMany({
        where: { externalPaymentId, status: PaymentStatus.REFUND_REQUESTED },
        data: { status: PaymentStatus.REFUND_FAILED },
      });
    }
  }

  private async paymentRefunded(
    externalPaymentId: string,
    verified?: MercadoPagoOrder,
  ): Promise<boolean> {
    const known = await this.prisma.payment.count({
      where: { externalPaymentId },
    });
    if (!known) {
      this.logger.warn(
        `Estorno recebido para pagamento desconhecido ${externalPaymentId}.`,
      );
      return true;
    }
    const order =
      verified ?? (await this.mercadoPago.getOrder(externalPaymentId));
    if (order.status !== MercadoPagoOrderStatus.REFUNDED) {
      this.logger.warn(
        `Evento de estorno ignorado: order ${externalPaymentId} está ${order.status} no Mercado Pago.`,
      );
      return false;
    }
    const notificationIds = await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { externalPaymentId },
        select: {
          reservationId: true,
          reservation: {
            select: { guestProfile: { select: { userId: true } } },
          },
        },
      });
      if (!payment) {
        return [];
      }
      const { count } = await tx.payment.updateMany({
        where: { externalPaymentId, status: { not: PaymentStatus.REFUNDED } },
        data: { status: PaymentStatus.REFUNDED },
      });
      if (count === 0 || !payment.reservationId || !payment.reservation) {
        return [];
      }
      return this.notifications.notify(tx, [
        {
          userId: payment.reservation.guestProfile.userId,
          type: NotificationType.PAYMENT_REFUNDED,
          reservationId: payment.reservationId,
        },
      ]);
    });
    await this.notifications.dispatch(notificationIds);
    return true;
  }
}
