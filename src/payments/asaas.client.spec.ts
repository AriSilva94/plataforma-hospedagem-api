import { AsaasClient, AsaasRequestError } from './asaas.client';

const WEBHOOK_TOKEN = 'webhook-token-with-more-than-32-characters';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('AsaasClient', () => {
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
  let client: AsaasClient;

  beforeEach(() => {
    env.ASAAS_API_URL = 'https://api-sandbox.asaas.com';
    env.ASAAS_API_KEY = 'secret-api-key';
    env.ASAAS_PIX_ADDRESS_KEY = 'pix-key';
    env.ASAAS_WEBHOOK_TOKEN = WEBHOOK_TOKEN;
    fetchMock.mockReset();
    global.fetch = fetchMock;
    client = new AsaasClient(environmentService);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('creates a static pix qr with the exact body and auth header', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { id: 'qr-1', encodedImage: 'img', payload: 'pay' }),
    );

    const result = await client.createStaticPixQr({
      reservationId: 'res-1',
      amountCents: 15000,
      description: 'Reserva',
    });

    expect(result).toEqual({ id: 'qr-1', encodedImage: 'img', payload: 'pay' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api-sandbox.asaas.com/v3/pix/qrCodes/static');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ access_token: 'secret-api-key' });
    expect(JSON.parse(init.body as string)).toEqual({
      addressKey: 'pix-key',
      description: 'Reserva',
      value: 150,
      expirationSeconds: 900,
      allowsMultiplePayments: false,
      externalReference: 'res-1',
      format: 'ALL',
    });
  });

  it('deletes a static pix qr', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await client.deleteStaticPixQr('qr-1');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api-sandbox.asaas.com/v3/pix/qrCodes/static/qr-1',
    );
    expect(init.method).toBe('DELETE');
  });

  it('maps getPayment keeping value in reais and null when pixQrCodeId is absent', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: 'pay_1',
        value: 150,
        status: 'RECEIVED',
        pixQrCodeId: 'qr-1',
        extra: 'x',
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { id: 'pay_2', value: 10.5, status: 'PENDING' }),
    );

    await expect(client.getPayment('pay_1')).resolves.toEqual({
      id: 'pay_1',
      value: 150,
      status: 'RECEIVED',
      pixQrCodeId: 'qr-1',
    });
    await expect(client.getPayment('pay_2')).resolves.toEqual({
      id: 'pay_2',
      value: 10.5,
      status: 'PENDING',
      pixQrCodeId: null,
    });
  });

  it('refunds a payment without body and tolerates an empty response', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await client.refundPayment('pay_1');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api-sandbox.asaas.com/v3/payments/pay_1/refund');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
  });

  it('passes an abort signal to fetch', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await client.refundPayment('pay_1');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('propagates fetch failures such as timeouts', async () => {
    fetchMock.mockRejectedValue(new DOMException('timeout', 'TimeoutError'));

    await expect(client.refundPayment('pay_1')).rejects.toThrow('timeout');
  });

  it('throws AsaasRequestError with status and description on http errors', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { errors: [{ description: 'Chave inválida' }] }),
    );

    const error = await client.getPayment('pay_1').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AsaasRequestError);
    expect((error as AsaasRequestError).status).toBe(400);
    expect((error as AsaasRequestError).message).toContain('Chave inválida');
    expect((error as AsaasRequestError).message).not.toContain(
      'secret-api-key',
    );
  });

  it('throws AsaasRequestError when the error body is not json', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 502 }));

    await expect(client.getPayment('pay_1')).rejects.toMatchObject({
      status: 502,
    });
  });

  describe('isValidWebhookToken', () => {
    it('accepts only the exact token', () => {
      expect(client.isValidWebhookToken(WEBHOOK_TOKEN)).toBe(true);
      expect(client.isValidWebhookToken(WEBHOOK_TOKEN.slice(0, 10))).toBe(
        false,
      );
      expect(client.isValidWebhookToken(`${WEBHOOK_TOKEN}x`)).toBe(false);
      expect(client.isValidWebhookToken('x'.repeat(WEBHOOK_TOKEN.length))).toBe(
        false,
      );
      expect(client.isValidWebhookToken(undefined)).toBe(false);
    });

    it('rejects everything when the token is not configured', () => {
      env.ASAAS_WEBHOOK_TOKEN = undefined;
      expect(client.isValidWebhookToken('')).toBe(false);
      expect(client.isValidWebhookToken('anything')).toBe(false);
    });

    it('treats a configured token shorter than 32 characters as not configured', () => {
      const short = 'x'.repeat(31);
      env.ASAAS_WEBHOOK_TOKEN = short;
      expect(client.isValidWebhookToken(short)).toBe(false);
    });

    it('accepts a configured token with exactly 32 characters', () => {
      const minimum = 'y'.repeat(32);
      env.ASAAS_WEBHOOK_TOKEN = minimum;
      expect(client.isValidWebhookToken(minimum)).toBe(true);
    });
  });
});
