import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

const PIX_EXPIRATION_TIME = 'PT30M';
const REQUEST_TIMEOUT_MS = 10000;
const IDEMPOTENCY_KEY_ALREADY_USED = 409;

export const MercadoPagoOrderStatus = {
  PROCESSED: 'processed',
  REFUNDED: 'refunded',
} as const;

export const MercadoPagoOrderStatusDetail = {
  ACCREDITED: 'accredited',
} as const;

export class MercadoPagoRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'MercadoPagoRequestError';
  }
}

export interface PixOrder {
  id: string;
  qrCode: string;
  qrCodeBase64: string | null;
}

export interface MercadoPagoOrder {
  id: string;
  status: string;
  statusDetail: string;
  externalReference: string | null;
  totalPaidAmount: string | null;
  netReceivedCents?: number | null;
}

export interface WebhookSignatureInput {
  signature: string | undefined;
  requestId: string | undefined;
  dataId: string | undefined;
}

interface OrderBody {
  id: string;
  status: string;
  status_detail: string;
  external_reference?: string | null;
  total_paid_amount?: string | null;
  transactions?: {
    payments?: {
      payment_method?: { qr_code?: string; qr_code_base64?: string };
    }[];
  };
}

interface ErrorBody {
  message?: string;
  errors?: { message?: string }[];
}

const toAmount = (cents: number): string => (cents / 100).toFixed(2);

function signatureParts(signature: string): { ts?: string; v1?: string } {
  const parts: Record<string, string> = {};
  for (const part of signature.split(',')) {
    const separator = part.indexOf('=');
    if (separator > 0) {
      parts[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  return { ts: parts.ts, v1: parts.v1 };
}

@Injectable()
export class MercadoPagoClient {
  constructor(private readonly environmentService: EnvironmentService) {}

  async createPixOrder(input: {
    reservationId: string;
    amountCents: number;
    description: string;
    payerEmail: string;
    payerFirstName: string;
  }): Promise<PixOrder> {
    const amount = toAmount(input.amountCents);
    const order = await this.requestJson<OrderBody>(
      'POST',
      '/v1/orders',
      input.reservationId,
      {
        type: 'online',
        processing_mode: 'automatic',
        external_reference: input.reservationId,
        total_amount: amount,
        description: input.description,
        payer: { email: input.payerEmail, first_name: input.payerFirstName },
        transactions: {
          payments: [
            {
              amount,
              payment_method: { id: 'pix', type: 'bank_transfer' },
              expiration_time: PIX_EXPIRATION_TIME,
            },
          ],
        },
      },
    );
    const paymentMethod = order.transactions?.payments?.[0]?.payment_method;
    if (!paymentMethod?.qr_code) {
      throw new MercadoPagoRequestError(
        502,
        `Mercado Pago não devolveu o código PIX da order ${order.id}`,
      );
    }
    return {
      id: order.id,
      qrCode: paymentMethod.qr_code,
      qrCodeBase64: paymentMethod.qr_code_base64 || null,
    };
  }

  async cancelOrder(id: string): Promise<void> {
    await this.request(
      'POST',
      `/v1/orders/${encodeURIComponent(id)}/cancel`,
      `cancel-${id}`,
    );
  }

  async getOrder(id: string): Promise<MercadoPagoOrder> {
    const order = await this.requestJson<OrderBody>(
      'GET',
      `/v1/orders/${encodeURIComponent(id)}`,
    );
    return {
      id: order.id,
      status: order.status,
      statusDetail: order.status_detail,
      externalReference: order.external_reference ?? null,
      totalPaidAmount: order.total_paid_amount ?? null,
    };
  }

  async refundOrder(id: string): Promise<void> {
    try {
      await this.request(
        'POST',
        `/v1/orders/${encodeURIComponent(id)}/refund`,
        `refund-${id}`,
      );
    } catch (error) {
      if (
        error instanceof MercadoPagoRequestError &&
        error.status === IDEMPOTENCY_KEY_ALREADY_USED
      ) {
        return;
      }
      throw error;
    }
  }

  isValidWebhookSignature(input: WebhookSignatureInput): boolean {
    const secret = this.environmentService.get('MERCADO_PAGO_WEBHOOK_SECRET');
    if (!secret || !input.signature) {
      return false;
    }
    const { ts, v1 } = signatureParts(input.signature);
    if (!ts || !v1) {
      return false;
    }
    const manifest = [
      input.dataId ? `id:${input.dataId.toLowerCase()};` : '',
      input.requestId ? `request-id:${input.requestId};` : '',
      `ts:${ts};`,
    ].join('');
    const expected = Buffer.from(
      createHmac('sha256', secret).update(manifest).digest('hex'),
    );
    const received = Buffer.from(v1);
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  }

  private async requestJson<T>(
    method: string,
    path: string,
    idempotencyKey?: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.request(method, path, idempotencyKey, body);
    return (await response.json()) as T;
  }

  private async request(
    method: string,
    path: string,
    idempotencyKey?: string,
    body?: unknown,
  ): Promise<Response> {
    const baseUrl = this.environmentService.getOrThrow('MERCADO_PAGO_API_URL');
    const accessToken = this.environmentService.getOrThrow(
      'MERCADO_PAGO_ACCESS_TOKEN',
    );
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new MercadoPagoRequestError(
        response.status,
        await this.errorMessage(method, path, response),
      );
    }
    return response;
  }

  private async errorMessage(
    method: string,
    path: string,
    response: Response,
  ): Promise<string> {
    let description: string | undefined;
    try {
      const body = (await response.json()) as ErrorBody;
      description = body.errors?.[0]?.message ?? body.message;
    } catch {
      description = undefined;
    }
    const base = `Mercado Pago ${method} ${path} falhou com status ${response.status}`;
    return description ? `${base}: ${description}` : base;
  }
}
