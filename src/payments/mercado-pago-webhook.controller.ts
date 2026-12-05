import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import {
  PaymentResource,
  WebhookEventStatus,
} from '../generated/prisma/client';
import { createHash } from 'crypto';
import { isUniqueConstraintError } from '../infrastructure/prisma/prisma-error';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MercadoPagoClient } from './mercado-pago.client';
import { MERCADO_PAGO_PROVIDER } from './payment-processor.service';
import { PaymentsQueue } from './payments-queue';

const MAX_IDENTIFIER_LENGTH = 255;
const PENDING_STATUSES: WebhookEventStatus[] = [
  WebhookEventStatus.RECEIVED,
  WebhookEventStatus.FAILED,
];

type OrderEvent = {
  id: string;
  action: string;
  orderId: string;
  resourceType: PaymentResource;
  sellerId: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_IDENTIFIER_LENGTH;

function parseEvent(body: unknown, dataId: unknown): OrderEvent | null {
  if (!isRecord(body) || !isIdentifier(body.action) || !isIdentifier(dataId)) {
    return null;
  }
  if (body.type === 'payment') {
    const sellerId =
      typeof body.user_id === 'number' && Number.isSafeInteger(body.user_id)
        ? String(body.user_id)
        : body.user_id;
    if (
      !isIdentifier(sellerId) ||
      !/^\d+$/.test(sellerId) ||
      !/^\d+$/.test(dataId) ||
      !isRecord(body.data) ||
      String(body.data.id) !== dataId
    )
      return null;
    const notificationId =
      typeof body.id === 'number' || typeof body.id === 'string'
        ? String(body.id)
        : null;
    const fingerprint =
      notificationId && isIdentifier(notificationId)
        ? notificationId
        : createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return {
      id: `payment:${sellerId}:${fingerprint}`,
      action: body.action,
      orderId: dataId,
      resourceType: PaymentResource.PAYMENT,
      sellerId,
    };
  }
  if (body.type !== undefined && body.type !== 'order') return null;
  return {
    id: `${dataId}:${body.action}`,
    action: body.action,
    orderId: dataId,
    resourceType: PaymentResource.ORDER,
    sellerId: null,
  };
}

@Controller('webhooks/mercado-pago')
@SkipThrottle()
export class MercadoPagoWebhookController {
  constructor(
    private readonly mercadoPago: MercadoPagoClient,
    private readonly prisma: PrismaService,
    private readonly queue: PaymentsQueue,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(
    @Headers('x-signature') signature: string | undefined,
    @Headers('x-request-id') requestId: string | undefined,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    const dataId = query['data.id'];
    if (
      !this.mercadoPago.isValidWebhookSignature({
        signature,
        requestId,
        dataId: typeof dataId === 'string' ? dataId : undefined,
      })
    ) {
      throw new UnauthorizedException('Assinatura do webhook inválida.');
    }
    const event = parseEvent(body, dataId);
    if (!event) {
      throw new BadRequestException('Evento do webhook inválido.');
    }
    const eventId = await this.record(event);
    if (eventId) {
      await this.queue.enqueue(eventId);
    }
    return { received: true };
  }

  private async record(event: OrderEvent): Promise<string | null> {
    try {
      const row = await this.prisma.processedWebhookEvent.create({
        data: {
          provider: MERCADO_PAGO_PROVIDER,
          externalEventId: event.id,
          eventType: event.action,
          externalPaymentId: event.orderId,
          resourceType: event.resourceType,
          sellerId: event.sellerId,
          status: WebhookEventStatus.RECEIVED,
        },
        select: { id: true },
      });
      return row.id;
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
      const existing =
        await this.prisma.processedWebhookEvent.findUniqueOrThrow({
          where: { externalEventId: event.id },
          select: { id: true, status: true },
        });
      return PENDING_STATUSES.includes(existing.status) ? existing.id : null;
    }
  }
}
