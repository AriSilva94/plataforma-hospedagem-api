import { createServer, IncomingMessage, ServerResponse } from 'node:http';

const callbackPath = '/owner/payment-connection/callback';
const webhookPath = '/webhooks/mercado-pago';
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const FORWARDED_WEBHOOK_HEADERS = [
  'content-type',
  'x-signature',
  'x-request-id',
];

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_WEBHOOK_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function forwardWebhook(
  request: IncomingMessage,
  response: ServerResponse,
  incoming: URL,
  backendPort: number,
) {
  const body = await readBody(request);
  if (!body) {
    response.writeHead(413).end();
    return;
  }
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_WEBHOOK_HEADERS) {
    const value = request.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  try {
    const result = await fetch(
      `http://localhost:${backendPort}${webhookPath}${incoming.search}`,
      { method: 'POST', headers, body: new Uint8Array(body) },
    );
    response.writeHead(result.status).end();
  } catch {
    response.writeHead(502).end();
  }
}

export function createOAuthLocalCallbackRelay(backendPort: number) {
  if (
    !Number.isInteger(backendPort) ||
    backendPort < 1 ||
    backendPort > 65535
  ) {
    throw new Error('Porta do backend inválida.');
  }
  return createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    let incoming: URL;
    try {
      incoming = new URL(request.url ?? '/', 'http://relay.invalid');
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (incoming.pathname === webhookPath) {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      void forwardWebhook(request, response, incoming, backendPort);
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405).end();
      return;
    }
    if (incoming.pathname !== callbackPath) {
      response.writeHead(404).end();
      return;
    }
    const state = incoming.searchParams.get('state') ?? '';
    const code = incoming.searchParams.get('code');
    const error = incoming.searchParams.get('error');
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(state) ||
      incoming.searchParams.getAll('state').length !== 1 ||
      incoming.searchParams.getAll('code').length > 1 ||
      incoming.searchParams.getAll('error').length > 1 ||
      (code !== null && error !== null) ||
      (!(code && code.length <= 2048) &&
        !(error && /^[a-z_]{1,128}$/.test(error)))
    ) {
      response.writeHead(400).end();
      return;
    }
    const destination = new URL(
      `http://localhost:${backendPort}${callbackPath}`,
    );
    destination.searchParams.set('state', state);
    if (code) destination.searchParams.set('code', code);
    if (error) destination.searchParams.set('error', error);
    response.writeHead(302, { Location: destination.href }).end();
  });
}
