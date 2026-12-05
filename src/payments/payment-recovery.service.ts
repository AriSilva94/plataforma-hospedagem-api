import { Injectable, Logger } from '@nestjs/common';
import {
  PaymentResource,
  PaymentStatus,
  ReservationStatus,
  WebhookEventStatus,
} from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { PaymentsQueue } from './payments-queue';
import { MERCADO_PAGO_PROVIDER } from './payment-processor.service';

const BATCH_SIZE = 100;
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

@Injectable()
export class PaymentRecoveryService {
  private readonly logger = new Logger(PaymentRecoveryService.name);
  private eventCursor?: string;
  private reservationCursor?: string;
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: PaymentsQueue,
  ) {}

  async recover(now = new Date()): Promise<void> {
    const cutoff = new Date(now.getTime() - RECONCILE_INTERVAL_MS);
    const events = await this.prisma.processedWebhookEvent.findMany({
      where: {
        provider: MERCADO_PAGO_PROVIDER,
        status: {
          in: [WebhookEventStatus.RECEIVED, WebhookEventStatus.FAILED],
        },
        receivedAt: { lt: cutoff },
        ...(this.eventCursor ? { id: { gt: this.eventCursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      select: { id: true },
    });
    this.eventCursor =
      events.length === BATCH_SIZE ? events.at(-1)?.id : undefined;
    for (const event of events) await this.enqueue(event.id);
    const reservations = await this.prisma.reservation.findMany({
      where: {
        paymentOrderId: { not: null },
        ...(this.reservationCursor
          ? { id: { gt: this.reservationCursor } }
          : {}),
        OR: [
          {
            status: {
              in: [
                ReservationStatus.AWAITING_PAYMENT,
                ReservationStatus.EXPIRED,
                ReservationStatus.CANCELLED,
              ],
            },
            payments: { none: {} },
            createdAt: { lt: cutoff },
          },
          { payments: { some: { status: PaymentStatus.REFUND_REQUESTED } } },
        ],
      },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
      select: {
        id: true,
        paymentOrderId: true,
        paymentResource: true,
        paymentConnection: { select: { sellerId: true } },
        payments: {
          where: { status: PaymentStatus.REFUND_REQUESTED },
          select: { externalPaymentId: true },
        },
      },
    });
    this.reservationCursor =
      reservations.length === BATCH_SIZE ? reservations.at(-1)?.id : undefined;
    for (const reservation of reservations) {
      const ids =
        reservation.payments.length > 0
          ? reservation.payments.map((payment) => payment.externalPaymentId)
          : [reservation.paymentOrderId];
      for (const id of ids) {
        if (!id) continue;
        try {
          const eventType =
            reservation.paymentResource === PaymentResource.PAYMENT
              ? 'payment.updated'
              : reservation.payments.length > 0
                ? 'order.refunded'
                : 'order.processed';
          const key = `reconcile:${reservation.paymentResource}:${id}:${Math.floor(now.getTime() / RECONCILE_INTERVAL_MS)}`;
          const event = await this.prisma.processedWebhookEvent.upsert({
            where: { externalEventId: key },
            update: {},
            create: {
              provider: MERCADO_PAGO_PROVIDER,
              externalEventId: key,
              externalPaymentId: id,
              eventType,
              resourceType: reservation.paymentResource,
              sellerId: reservation.paymentConnection?.sellerId,
              status: WebhookEventStatus.RECEIVED,
            },
            select: { id: true, status: true },
          });
          if (
            event.status === WebhookEventStatus.RECEIVED ||
            event.status === WebhookEventStatus.FAILED
          )
            await this.enqueue(event.id);
        } catch {
          this.logger.error(
            `Falha ao reconciliar o pagamento da reserva ${reservation.id}.`,
          );
        }
      }
    }
  }

  private async enqueue(id: string) {
    try {
      await this.queue.enqueue(id);
    } catch {
      this.logger.error(`Falha ao reenfileirar o evento ${id}.`);
    }
  }
}
