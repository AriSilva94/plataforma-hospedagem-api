import { Injectable } from '@nestjs/common';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { MercadoPagoRequestError, PixOrder } from './mercado-pago.client';

export interface SellerPayment extends PixOrder {
  status: string;
  statusDetail: string;
  externalReference: string | null;
  amountCents: number;
  currency: string;
  collectorId: string;
  applicationId: string | null;
  netReceivedCents: number | null;
}

export interface CreateSellerPix {
  reservationId: string;
  amountCents: number;
  description: string;
  payerEmail: string;
  payerFirstName: string;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const identifier = (value: unknown): string | null => {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : null;
};

@Injectable()
export class MercadoPagoPaymentsClient {
  constructor(private readonly environment: EnvironmentService) {}

  async createPix(
    input: CreateSellerPix,
    token: string,
  ): Promise<SellerPayment> {
    if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      throw new MercadoPagoRequestError(400, 'Valor de pagamento inválido.');
    }
    const result = await this.request(
      'POST',
      '/v1/payments',
      token,
      {
        transaction_amount: input.amountCents / 100,
        description: input.description,
        payment_method_id: 'pix',
        external_reference: input.reservationId,
        date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        payer: { email: input.payerEmail, first_name: input.payerFirstName },
      },
      input.reservationId,
    );
    const payment = this.parse(result);
    if (!payment.qrCode)
      throw new MercadoPagoRequestError(502, 'Pagamento sem código PIX.');
    return payment;
  }

  async getPayment(id: string, token: string): Promise<SellerPayment> {
    return this.parse(
      await this.request(
        'GET',
        `/v1/payments/${encodeURIComponent(id)}`,
        token,
      ),
    );
  }

  async cancelPayment(id: string, token: string): Promise<void> {
    await this.request(
      'PUT',
      `/v1/payments/${encodeURIComponent(id)}`,
      token,
      { status: 'cancelled' },
      `cancel-${id}`,
    );
  }

  async refundPayment(id: string, token: string): Promise<void> {
    await this.request(
      'POST',
      `/v1/payments/${encodeURIComponent(id)}/refunds`,
      token,
      {},
      `refund-${id}`,
    );
  }

  private parse(value: unknown): SellerPayment {
    const body = record(value);
    const id = identifier(body.id);
    const collectorId = identifier(body.collector_id);
    const amount = body.transaction_amount;
    const paidAmount =
      body.status === 'approved'
        ? record(body.transaction_details).total_paid_amount
        : amount;
    if (
      !id ||
      !collectorId ||
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      typeof paidAmount !== 'number' ||
      !Number.isFinite(paidAmount) ||
      paidAmount <= 0 ||
      !Number.isSafeInteger(Math.round(paidAmount * 100)) ||
      body.payment_method_id !== 'pix' ||
      !Number.isSafeInteger(Math.round(amount * 100)) ||
      typeof body.status !== 'string' ||
      typeof body.currency_id !== 'string' ||
      typeof body.live_mode !== 'boolean' ||
      (body.application_id != null && !identifier(body.application_id)) ||
      body.live_mode !==
        (this.environment.get('MERCADO_PAGO_TEST_MODE') === 'false')
    ) {
      throw new MercadoPagoRequestError(
        502,
        'Resposta de pagamento inválida ou incompatível com o ambiente de pagamento.',
      );
    }
    const transaction = record(
      record(body.point_of_interaction).transaction_data,
    );
    const netReceived = record(body.transaction_details).net_received_amount;
    return {
      id,
      collectorId,
      status: body.status,
      statusDetail:
        typeof body.status_detail === 'string' ? body.status_detail : '',
      externalReference:
        typeof body.external_reference === 'string'
          ? body.external_reference
          : null,
      amountCents: Math.round(paidAmount * 100),
      netReceivedCents:
        body.status === 'approved' &&
        typeof netReceived === 'number' &&
        Number.isFinite(netReceived) &&
        netReceived >= 0 &&
        netReceived <= paidAmount
          ? Math.round(netReceived * 100)
          : null,
      currency: body.currency_id,
      applicationId:
        body.application_id == null ? null : identifier(body.application_id),
      qrCode:
        typeof transaction.qr_code === 'string' ? transaction.qr_code : '',
      qrCodeBase64:
        typeof transaction.qr_code_base64 === 'string' &&
        transaction.qr_code_base64
          ? transaction.qr_code_base64
          : null,
    };
  }

  private async request(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    key?: string,
  ): Promise<unknown> {
    const response = await fetch(
      `${this.environment.getOrThrow('MERCADO_PAGO_API_URL')}${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(key ? { 'x-idempotency-key': key } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) {
      const details = await errorDetails(response);
      throw new MercadoPagoRequestError(
        response.status,
        `Mercado Pago ${method} ${path} falhou com status ${response.status}${details ? ` (${details})` : ''}.`,
      );
    }
    return response.json();
  }
}

async function errorDetails(response: Response): Promise<string> {
  const body = record(await response.json().catch(() => null));
  const causes = Array.isArray(body.cause)
    ? body.cause
        .map((cause: unknown) => record(cause).code)
        .filter(
          (code): code is string | number =>
            typeof code === 'string' || typeof code === 'number',
        )
    : [];
  return [
    ['request_id', response.headers.get('x-request-id')],
    ['error', typeof body.error === 'string' ? body.error : null],
    ['cause', causes.length ? causes.join(',') : null],
    [
      'message',
      typeof body.message === 'string' ? body.message.slice(0, 200) : null,
    ],
  ]
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
}
