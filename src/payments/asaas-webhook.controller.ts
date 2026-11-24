import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { WebhookEventStatus } from '../generated/prisma/client';
import { isUniqueConstraintError } from '../infrastructure/prisma/prisma-error';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { AsaasClient } from './asaas.client';
import { ASAAS_PROVIDER } from './payment-processor.service';
import { PaymentsQueue } from './payments-queue';

const PAYMENT_EVENT_PREFIX = 'PAYMENT_';
const MAX_IDENTIFIER_LENGTH = 255;
const PENDING_STATUSES: WebhookEventStatus[] = [
  WebhookEventStatus.RECEIVED,
  WebhookEventStatus.FAILED,
];

type AsaasEvent = { id: string; event: string; paymentId?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_IDENTIFIER_LENGTH;

function parseEvent(body: unknown): AsaasEvent | null {
  if (!isRecord(body) || !isIdentifier(body.id) || !isIdentifier(body.event)) {
    return null;
  }
  const paymentId =
    isRecord(body.payment) && isIdentifier(body.payment.id)
      ? body.payment.id
      : undefined;
  if (body.event.startsWith(PAYMENT_EVENT_PREFIX) && !paymentId) {
    return null;
  }
  return { id: body.id, event: body.event, paymentId };
}

@Controller('webhooks/asaas')
@SkipThrottle()
export class AsaasWebhookController {
  constructor(
    private readonly asaas: AsaasClient,
    private readonly prisma: PrismaService,
    private readonly queue: PaymentsQueue,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(
    @Headers('asaas-access-token') token: string | undefined,
    @Body() body: unknown,
  ) {
    if (!this.asaas.isValidWebhookToken(token)) {
      throw new UnauthorizedException('Token do webhook inválido.');
    }
    const event = parseEvent(body);
    if (!event) {
      throw new BadRequestException('Evento do webhook inválido.');
    }
    const eventId = await this.record(event);
    if (eventId) {
      await this.queue.enqueue(eventId);
    }
    return { received: true };
  }

  private async record(event: AsaasEvent): Promise<string | null> {
    try {
      const row = await this.prisma.processedWebhookEvent.create({
        data: {
          provider: ASAAS_PROVIDER,
          externalEventId: event.id,
          eventType: event.event,
          externalPaymentId: event.paymentId,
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
