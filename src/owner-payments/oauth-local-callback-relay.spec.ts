import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { createOAuthLocalCallbackRelay } from './oauth-local-callback-relay';

describe('OAuth local callback relay', () => {
  const state = 's'.repeat(43);

  it('forwards only OAuth fields to the fixed local callback without consuming the authorization', async () => {
    const server = createOAuthLocalCallbackRelay(3030);
    const result = await request(server).get(
      `/owner/payment-connection/callback?code=private-code&state=${state}&redirect_uri=https://evil.example`,
    );
    expect(result.status).toBe(302);
    const destination = new URL(result.headers.location);
    expect(destination.origin).toBe('http://localhost:3030');
    expect(destination.pathname).toBe('/owner/payment-connection/callback');
    expect(destination.searchParams.get('code')).toBe('private-code');
    expect(destination.searchParams.get('state')).toBe(state);
    expect(destination.searchParams.has('redirect_uri')).toBe(false);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.headers['referrer-policy']).toBe('no-referrer');
  });

  it('forwards a refusal with state and never includes provider error descriptions', async () => {
    const result = await request(createOAuthLocalCallbackRelay(3030)).get(
      `/owner/payment-connection/callback?error=access_denied&error_description=private&state=${state}`,
    );
    const destination = new URL(result.headers.location);
    expect(destination.searchParams.get('error')).toBe('access_denied');
    expect(destination.searchParams.has('error_description')).toBe(false);
  });

  it.each(['/users/me', '/owner/payment-connection/authorize', '/'])(
    'never exposes the backend route %s',
    async (path) => {
      await request(createOAuthLocalCallbackRelay(3030)).get(path).expect(404);
    },
  );

  it('rejects invalid states, oversized codes and non-GET methods', async () => {
    const server = createOAuthLocalCallbackRelay(3030);
    await request(server)
      .get('/owner/payment-connection/callback?code=code&state=invalid')
      .expect(400);
    await request(server)
      .get(
        `/owner/payment-connection/callback?code=${'c'.repeat(2049)}&state=${state}`,
      )
      .expect(400);
    await request(server)
      .post('/owner/payment-connection/callback')
      .expect(405);
  });

  describe('Mercado Pago webhook', () => {
    let backend: Server;
    let backendPort: number;
    let received: {
      url?: string;
      headers: IncomingHttpHeaders;
      body: string;
    };

    beforeEach(async () => {
      received = { headers: {}, body: '' };
      backend = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk.toString()));
        req.on('end', () => {
          received = { url: req.url, headers: req.headers, body };
          res.writeHead(401).end('backend detail');
        });
      });
      await new Promise<void>((resolve) => backend.listen(0, resolve));
      backendPort = (backend.address() as AddressInfo).port;
    });

    afterEach(() => backend.close());

    it('forwards the signed notification and returns only the backend status', async () => {
      const result = await request(createOAuthLocalCallbackRelay(backendPort))
        .post('/webhooks/mercado-pago?data.id=123&type=payment')
        .set('x-signature', 'ts=1,v1=abc')
        .set('x-request-id', 'request-1')
        .set('Cookie', 'refresh=private')
        .set('Authorization', 'Bearer private')
        .send({ type: 'payment', data: { id: '123' } });

      expect(result.status).toBe(401);
      expect(result.text).toBe('');
      expect(received.url).toBe(
        '/webhooks/mercado-pago?data.id=123&type=payment',
      );
      expect(received.headers['x-signature']).toBe('ts=1,v1=abc');
      expect(received.headers['x-request-id']).toBe('request-1');
      expect(received.headers['content-type']).toContain('application/json');
      expect(received.headers.cookie).toBeUndefined();
      expect(received.headers.authorization).toBeUndefined();
      expect(JSON.parse(received.body)).toEqual({
        type: 'payment',
        data: { id: '123' },
      });
    });

    it('rejects other methods and oversized bodies without calling the backend', async () => {
      const server = createOAuthLocalCallbackRelay(backendPort);
      await request(server).get('/webhooks/mercado-pago').expect(405);
      await request(server)
        .post('/webhooks/mercado-pago')
        .set('Content-Type', 'text/plain')
        .send('x'.repeat(64 * 1024 + 1))
        .expect(413);
      expect(received.url).toBeUndefined();
    });

    it('answers 502 when the backend is unreachable', async () => {
      backend.close();
      await request(createOAuthLocalCallbackRelay(backendPort))
        .post('/webhooks/mercado-pago')
        .send({})
        .expect(502);
    });
  });
});
