import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  OwnerPaymentConnectionSource,
  OwnerPaymentConnectionStatus,
  PaymentResource,
} from '../generated/prisma/client';
import { isUUID } from 'class-validator';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { OwnerPaymentsService } from '../owner-payments/owner-payments.service';
import {
  MercadoPagoClient,
  MercadoPagoOrder,
  PixOrder,
} from './mercado-pago.client';
import {
  CreateSellerPix,
  MercadoPagoPaymentsClient,
  SellerPayment,
} from './mercado-pago-payments.client';

@Injectable()
export class ReservationPaymentsService {
  private readonly logger = new Logger(ReservationPaymentsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly owners: OwnerPaymentsService,
    private readonly legacy: MercadoPagoClient,
    private readonly payments: MercadoPagoPaymentsClient,
    private readonly environment: EnvironmentService,
  ) {}

  async createPix(
    input: CreateSellerPix,
    connectionId: string,
  ): Promise<PixOrder> {
    const connection =
      await this.prisma.ownerPaymentConnection.findUniqueOrThrow({
        where: { id: connectionId },
      });
    if (connection.status !== OwnerPaymentConnectionStatus.CONNECTED)
      throw new ConflictException(
        'O proprietário precisa conectar sua conta Mercado Pago para receber reservas.',
      );
    const token = await this.owners.getAccessToken(connectionId);
    const result = await this.payments.createPix(input, token);
    try {
      this.assertPayment(result, connection, input.reservationId);
      if (result.amountCents !== input.amountCents)
        throw new ConflictException(
          'Valor da cobrança incompatível com a reserva.',
        );
    } catch (error) {
      try {
        await this.payments.cancelPayment(result.id, token);
      } catch {
        this.logger.error(
          `Não foi possível cancelar a cobrança incompatível ${result.id}.`,
        );
      }
      throw error;
    }
    return result;
  }

  async getOrder(
    id: string,
    resource?: PaymentResource,
    sellerId?: string,
  ): Promise<MercadoPagoOrder> {
    const reservation = await this.prisma.reservation.findUnique({
      where: { paymentOrderId: id },
      include: { paymentConnection: true },
    });
    const type =
      resource ?? reservation?.paymentResource ?? PaymentResource.ORDER;
    if (reservation && reservation.paymentResource !== type)
      throw new ConflictException('Tipo do pagamento incompatível.');
    if (type === PaymentResource.ORDER) {
      const order = await this.legacy.getOrder(id);
      if (order.externalReference && isUUID(order.externalReference)) {
        const referenced = await this.prisma.reservation.findUnique({
          where: { id: order.externalReference },
        });
        if (
          referenced &&
          referenced.paymentResource !== PaymentResource.ORDER
        ) {
          throw new ConflictException(
            'Order incompatível com o pagamento da reserva.',
          );
        }
      }
      return order;
    }
    const connection =
      reservation?.paymentConnection ??
      (sellerId
        ? await this.prisma.ownerPaymentConnection.findUnique({
            where: { sellerId },
          })
        : null);
    if (!connection || (sellerId && connection.sellerId !== sellerId)) {
      throw new ConflictException('Conta recebedora não identificada.');
    }
    const payment = await this.payments.getPayment(
      id,
      await this.owners.getAccessToken(connection.id),
    );
    if (payment.id !== id)
      throw new ConflictException('Identificador de pagamento incompatível.');
    this.assertPayment(payment, connection, reservation?.id);
    if (
      !reservation &&
      payment.externalReference &&
      isUUID(payment.externalReference)
    ) {
      const referenced = await this.prisma.reservation.findUnique({
        where: { id: payment.externalReference },
      });
      if (
        referenced &&
        (referenced.paymentResource !== PaymentResource.PAYMENT ||
          referenced.paymentConnectionId !== connection.id)
      ) {
        throw new ConflictException(
          'Pagamento não pertence à conta da reserva.',
        );
      }
    }
    return {
      id: payment.id,
      status: payment.status === 'approved' ? 'processed' : payment.status,
      statusDetail: payment.statusDetail,
      externalReference: payment.externalReference,
      totalPaidAmount: (payment.amountCents / 100).toFixed(2),
      netReceivedCents: payment.netReceivedCents,
    };
  }

  async cancelOrder(id: string, reservationId?: string): Promise<void> {
    const context = await this.context(id, reservationId);
    if (context.paymentResource === PaymentResource.ORDER)
      return this.legacy.cancelOrder(id);
    await this.payments.cancelPayment(
      id,
      await this.owners.getAccessToken(
        this.connectionId(context.paymentConnectionId),
      ),
    );
  }

  async refundOrder(id: string): Promise<void> {
    const payment = await this.prisma.payment.findUnique({
      where: { externalPaymentId: id },
      select: { reservationId: true },
    });
    const context = await this.context(id, payment?.reservationId ?? undefined);
    if (context.paymentResource === PaymentResource.ORDER)
      return this.legacy.refundOrder(id);
    await this.payments.refundPayment(
      id,
      await this.owners.getAccessToken(
        this.connectionId(context.paymentConnectionId),
      ),
    );
  }

  private async context(id: string, reservationId?: string) {
    return this.prisma.reservation.findUniqueOrThrow({
      where: reservationId ? { id: reservationId } : { paymentOrderId: id },
      select: { paymentResource: true, paymentConnectionId: true },
    });
  }

  private connectionId(id: string | null): string {
    if (!id) throw new ConflictException('Conta recebedora ausente.');
    return id;
  }

  private assertPayment(
    payment: SellerPayment,
    connection: { sellerId: string; source: OwnerPaymentConnectionSource },
    reference?: string,
  ) {
    const testCredential =
      connection.source === OwnerPaymentConnectionSource.TEST_CREDENTIAL;
    const appId = this.environment.get(
      testCredential
        ? 'MERCADO_PAGO_TEST_SELLER_APPLICATION_ID'
        : 'MERCADO_PAGO_CLIENT_ID',
    );
    if (
      payment.collectorId !== connection.sellerId ||
      payment.currency !== 'BRL' ||
      (reference !== undefined && payment.externalReference !== reference) ||
      (payment.applicationId !== null &&
        (testCredential || appId) &&
        payment.applicationId !== appId)
    ) {
      throw new ConflictException(
        'Pagamento incompatível com a conta recebedora da reserva.',
      );
    }
  }
}
