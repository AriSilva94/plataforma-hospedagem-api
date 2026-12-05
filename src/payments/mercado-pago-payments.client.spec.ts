import { MercadoPagoPaymentsClient } from './mercado-pago-payments.client';

describe('MercadoPagoPaymentsClient', () => {
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;
  let testMode = 'true';
  const environment = {
    get: (name: string) =>
      name === 'MERCADO_PAGO_TEST_MODE' ? testMode : undefined,
    getOrThrow: () => 'https://api.mercadopago.com',
  };
  const response = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200 });
  const payment = {
    id: 123,
    status: 'pending',
    status_detail: 'pending_waiting_transfer',
    transaction_amount: 150.5,
    currency_id: 'BRL',
    collector_id: 42,
    external_reference: 'reservation-id',
    live_mode: false,
    payment_method_id: 'pix',
    point_of_interaction: {
      transaction_data: { qr_code: 'pix-payload', qr_code_base64: '' },
    },
  };
  let client: MercadoPagoPaymentsClient;
  beforeEach(() => {
    fetchMock.mockReset();
    testMode = 'true';
    global.fetch = fetchMock;
    client = new MercadoPagoPaymentsClient(environment);
  });
  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('creates PIX on the seller account without a platform fee and uses a stable idempotency key', async () => {
    fetchMock.mockResolvedValue(response(payment));
    const result = await client.createPix(
      {
        reservationId: 'reservation-id',
        amountCents: 15050,
        description: 'Reserva',
        payerEmail: 'buyer@example.com',
        payerFirstName: 'Maria',
      },
      'seller-token',
    );
    expect(result).toMatchObject({
      id: '123',
      collectorId: '42',
      qrCode: 'pix-payload',
      qrCodeBase64: null,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.mercadopago.com/v1/payments');
    expect(init.headers).toMatchObject({
      authorization: 'Bearer seller-token',
      'x-idempotency-key': 'reservation-id',
    });
    if (typeof init.body !== 'string') throw new Error('JSON body expected');
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      transaction_amount: 150.5,
      payment_method_id: 'pix',
      external_reference: 'reservation-id',
    });
    expect(body).not.toHaveProperty('application_fee');
    const expires = new Date(String(body.date_of_expiration)).getTime();
    expect(expires - Date.now()).toBeGreaterThan(29 * 60 * 1000);
  });

  it('keeps the provider error code, cause codes and request id on failures', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'internal_error',
          message: 'x'.repeat(300),
          status: 500,
          cause: [{ code: 1001, description: 'ignored' }, { code: 'abc' }],
        }),
        { status: 500, headers: { 'x-request-id': 'request-123' } },
      ),
    );
    const failure = client.getPayment('123', 'seller-token');
    await expect(failure).rejects.toMatchObject({ status: 500 });
    await expect(failure).rejects.toThrow(
      `Mercado Pago GET /v1/payments/123 falhou com status 500 (request_id=request-123, error=internal_error, cause=1001,abc, message=${'x'.repeat(200)}).`,
    );
  });

  it('reports only the status when the error body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(client.getPayment('123', 'seller-token')).rejects.toThrow(
      'Mercado Pago GET /v1/payments/123 falhou com status 502.',
    );
  });

  it('accepts only live payments in production mode', async () => {
    testMode = 'false';
    fetchMock.mockResolvedValueOnce(response(payment));
    await expect(client.getPayment('123', 'seller-token')).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(response({ ...payment, live_mode: true }));
    await expect(
      client.getPayment('123', 'seller-token'),
    ).resolves.toMatchObject({ id: '123' });
  });

  it('rejects malformed monetary responses and real payments in test mode', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ ...payment, transaction_amount: '150.50' }),
    );
    await expect(client.getPayment('123', 'seller-token')).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(response({ ...payment, live_mode: true }));
    await expect(client.getPayment('123', 'seller-token')).rejects.toThrow();
  });

  it('uses the amount actually paid for approvals and rejects unexpected payment methods', async () => {
    fetchMock.mockResolvedValueOnce(
      response({
        ...payment,
        status: 'approved',
        transaction_details: { total_paid_amount: 149 },
      }),
    );
    await expect(
      client.getPayment('123', 'seller-token'),
    ).resolves.toMatchObject({ amountCents: 14900 });
    fetchMock.mockResolvedValueOnce(
      response({ ...payment, payment_method_id: 'master' }),
    );
    await expect(client.getPayment('123', 'seller-token')).rejects.toThrow();
  });

  it('reads the net amount received by the seller only for approved payments', async () => {
    fetchMock.mockResolvedValueOnce(
      response({
        ...payment,
        status: 'approved',
        transaction_details: {
          total_paid_amount: 150.5,
          net_received_amount: 149.01,
        },
      }),
    );
    await expect(
      client.getPayment('123', 'seller-token'),
    ).resolves.toMatchObject({ amountCents: 15050, netReceivedCents: 14901 });
    for (const details of [
      { total_paid_amount: 150.5, net_received_amount: 151 },
      { total_paid_amount: 150.5, net_received_amount: '149.01' },
      { total_paid_amount: 150.5 },
    ]) {
      fetchMock.mockResolvedValueOnce(
        response({
          ...payment,
          status: 'approved',
          transaction_details: details,
        }),
      );
      await expect(
        client.getPayment('123', 'seller-token'),
      ).resolves.toMatchObject({ netReceivedCents: null });
    }
    fetchMock.mockResolvedValueOnce(
      response({
        ...payment,
        transaction_details: { net_received_amount: 149.01 },
      }),
    );
    await expect(
      client.getPayment('123', 'seller-token'),
    ).resolves.toMatchObject({ netReceivedCents: null });
  });

  it('uses the seller token for cancellation and idempotent refunds without treating arbitrary conflicts as success', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(response(payment)));
    await client.cancelPayment('123', 'seller-token');
    await client.refundPayment('123', 'seller-token');
    expect(fetchMock.mock.calls[0]).toMatchObject([
      'https://api.mercadopago.com/v1/payments/123',
      { method: 'PUT', body: JSON.stringify({ status: 'cancelled' }) },
    ]);
    expect(fetchMock.mock.calls[1]).toMatchObject([
      'https://api.mercadopago.com/v1/payments/123/refunds',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer seller-token',
          'x-idempotency-key': 'refund-123',
        },
      },
    ]);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await expect(client.refundPayment('123', 'seller-token')).rejects.toThrow();
  });
});
