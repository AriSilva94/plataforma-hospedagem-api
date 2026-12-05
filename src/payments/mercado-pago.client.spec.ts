import { createHmac } from 'crypto';
import {
  MercadoPagoClient,
  MercadoPagoRequestError,
} from './mercado-pago.client';

const WEBHOOK_SECRET = 'webhook-secret';
const ORDER_ID = 'ORD01JP84C939T20S0P1DN382FQ6K';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function signature(manifest: string, ts = '1742505638683'): string {
  const v1 = createHmac('sha256', WEBHOOK_SECRET)
    .update(manifest)
    .digest('hex');
  return `ts=${ts},v1=${v1}`;
}

describe('MercadoPagoClient', () => {
  const env: Record<string, string | undefined> = {};
  const environmentService = {
    get: (name: string) => env[name],
    getOrThrow: (name: string) => {
      const value = env[name];
      if (!value) throw new Error(`missing ${name}`);
      return value;
    },
  };
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;
  let client: MercadoPagoClient;

  beforeEach(() => {
    env.MERCADO_PAGO_API_URL = 'https://api.mercadopago.com';
    env.MERCADO_PAGO_ACCESS_TOKEN = 'secret-access-token';
    env.MERCADO_PAGO_WEBHOOK_SECRET = WEBHOOK_SECRET;
    fetchMock.mockReset();
    global.fetch = fetchMock;
    client = new MercadoPagoClient(environmentService);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  const pixOrderResponse = (qrCodeBase64: string) =>
    jsonResponse(201, {
      id: ORDER_ID,
      status: 'action_required',
      status_detail: 'waiting_transfer',
      transactions: {
        payments: [
          {
            id: 'PAY01',
            payment_method: {
              id: 'pix',
              qr_code: '00020126580014br.gov.bcb.pix',
              qr_code_base64: qrCodeBase64,
            },
          },
        ],
      },
    });

  it('creates a 30 minute pix order with the exact body and headers', async () => {
    fetchMock.mockResolvedValue(pixOrderResponse('aW1hZ2Vt'));

    const result = await client.createPixOrder({
      reservationId: 'res-1',
      amountCents: 15050,
      description: 'Reserva',
      payerEmail: 'guest@example.com',
      payerFirstName: 'Maria',
    });

    expect(result).toEqual({
      id: ORDER_ID,
      qrCode: '00020126580014br.gov.bcb.pix',
      qrCodeBase64: 'aW1hZ2Vt',
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.mercadopago.com/v1/orders');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      authorization: 'Bearer secret-access-token',
      'x-idempotency-key': 'res-1',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      type: 'online',
      processing_mode: 'automatic',
      external_reference: 'res-1',
      total_amount: '150.50',
      description: 'Reserva',
      payer: { email: 'guest@example.com', first_name: 'Maria' },
      transactions: {
        payments: [
          {
            amount: '150.50',
            payment_method: { id: 'pix', type: 'bank_transfer' },
            expiration_time: 'PT30M',
          },
        ],
      },
    });
  });

  it('returns a null image when the qr code image comes empty', async () => {
    fetchMock.mockResolvedValue(pixOrderResponse(''));

    const result = await client.createPixOrder({
      reservationId: 'res-1',
      amountCents: 100,
      description: 'Reserva',
      payerEmail: 'guest@example.com',
      payerFirstName: 'APRO',
    });

    expect(result.qrCodeBase64).toBeNull();
  });

  it('fails when the order has no pix code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, { id: ORDER_ID, status: 'processing' }),
    );

    await expect(
      client.createPixOrder({
        reservationId: 'res-1',
        amountCents: 100,
        description: 'Reserva',
        payerEmail: 'guest@example.com',
        payerFirstName: 'Maria',
      }),
    ).rejects.toBeInstanceOf(MercadoPagoRequestError);
  });

  it('cancels an order with its own idempotency key', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { id: ORDER_ID }));

    await client.cancelOrder(ORDER_ID);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://api.mercadopago.com/v1/orders/${ORDER_ID}/cancel`,
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'x-idempotency-key': `cancel-${ORDER_ID}`,
    });
  });

  it('maps getOrder keeping amounts as strings and null when absent', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: ORDER_ID,
        status: 'processed',
        status_detail: 'accredited',
        external_reference: 'res-1',
        total_paid_amount: '150.50',
        extra: 'x',
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: 'ORD2',
        status: 'action_required',
        status_detail: 'waiting_transfer',
      }),
    );

    await expect(client.getOrder(ORDER_ID)).resolves.toEqual({
      id: ORDER_ID,
      status: 'processed',
      statusDetail: 'accredited',
      externalReference: 'res-1',
      totalPaidAmount: '150.50',
    });
    await expect(client.getOrder('ORD2')).resolves.toEqual({
      id: 'ORD2',
      status: 'action_required',
      statusDetail: 'waiting_transfer',
      externalReference: null,
      totalPaidAmount: null,
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).not.toHaveProperty('x-idempotency-key');
  });

  it('refunds the whole order without body and a fixed idempotency key', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { id: ORDER_ID }));

    await client.refundOrder(ORDER_ID);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://api.mercadopago.com/v1/orders/${ORDER_ID}/refund`,
    );
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(init.headers).toMatchObject({
      'x-idempotency-key': `refund-${ORDER_ID}`,
    });
  });

  it('treats a reused refund idempotency key as an already requested refund', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, {
        errors: [{ code: 'idempotency_key_already_used', message: 'used' }],
      }),
    );

    await expect(client.refundOrder(ORDER_ID)).resolves.toBeUndefined();
  });

  it('passes an abort signal to fetch', async () => {
    fetchMock.mockResolvedValue(jsonResponse(201, { id: ORDER_ID }));

    await client.refundOrder(ORDER_ID);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('propagates fetch failures such as timeouts', async () => {
    fetchMock.mockRejectedValue(new DOMException('timeout', 'TimeoutError'));

    await expect(client.refundOrder(ORDER_ID)).rejects.toThrow('timeout');
  });

  it('throws MercadoPagoRequestError with status and message on http errors', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { errors: [{ message: 'property_value' }] }),
    );

    const error = await client.getOrder(ORDER_ID).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MercadoPagoRequestError);
    expect((error as MercadoPagoRequestError).status).toBe(400);
    expect((error as MercadoPagoRequestError).message).toContain(
      'property_value',
    );
    expect((error as MercadoPagoRequestError).message).not.toContain(
      'secret-access-token',
    );
  });

  it('throws MercadoPagoRequestError when the error body is not json', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 502 }));

    await expect(client.getOrder(ORDER_ID)).rejects.toMatchObject({
      status: 502,
    });
  });

  describe('isValidWebhookSignature', () => {
    const requestId = '2066ca19-c6f1-498a-be75-1923005edd06';

    it('accepts the documented manifest with the lowercased data id', () => {
      const valid = signature(
        `id:${ORDER_ID.toLowerCase()};request-id:${requestId};ts:1742505638683;`,
      );

      expect(
        client.isValidWebhookSignature({
          signature: valid,
          requestId,
          dataId: ORDER_ID,
        }),
      ).toBe(true);
    });

    it('drops absent values from the manifest', () => {
      const valid = signature('ts:1742505638683;');

      expect(
        client.isValidWebhookSignature({
          signature: valid,
          requestId: undefined,
          dataId: undefined,
        }),
      ).toBe(true);
    });

    it('rejects a signature for another resource, request or secret', () => {
      const manifest = `id:${ORDER_ID.toLowerCase()};request-id:${requestId};ts:1742505638683;`;
      const valid = signature(manifest);

      expect(
        client.isValidWebhookSignature({
          signature: valid,
          requestId,
          dataId: 'ORD2',
        }),
      ).toBe(false);
      expect(
        client.isValidWebhookSignature({
          signature: valid,
          requestId: 'other',
          dataId: ORDER_ID,
        }),
      ).toBe(false);
      env.MERCADO_PAGO_WEBHOOK_SECRET = 'other-secret';
      expect(
        client.isValidWebhookSignature({
          signature: valid,
          requestId,
          dataId: ORDER_ID,
        }),
      ).toBe(false);
    });

    it('rejects malformed or missing signatures', () => {
      for (const value of [undefined, '', 'ts=1', 'v1=abc', 'ts=1,v1=abc']) {
        expect(
          client.isValidWebhookSignature({
            signature: value,
            requestId,
            dataId: ORDER_ID,
          }),
        ).toBe(false);
      }
    });

    it('rejects everything when the secret is not configured', () => {
      const valid = signature('ts:1742505638683;');
      env.MERCADO_PAGO_WEBHOOK_SECRET = undefined;

      expect(
        client.isValidWebhookSignature({
          signature: valid,
          requestId: undefined,
          dataId: undefined,
        }),
      ).toBe(false);
    });
  });
});
