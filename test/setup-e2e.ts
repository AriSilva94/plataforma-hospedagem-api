import { randomUUID } from 'crypto';

const runId = randomUUID();

process.env.THROTTLE_KEY_PREFIX = `e2e:${runId}`;
process.env.QUEUE_PREFIX = `e2e-queue:${runId}`;
process.env.MERCADO_PAGO_API_URL = 'https://mercadopago.invalid';
process.env.MERCADO_PAGO_ACCESS_TOKEN = 'e2e-mercado-pago-access-token';
process.env.MERCADO_PAGO_WEBHOOK_SECRET = 'e2e-mercado-pago-webhook-secret';
process.env.MERCADO_PAGO_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
  'base64',
);
process.env.MERCADO_PAGO_TEST_MODE = 'true';

jest.mock('nodemailer', () => {
  type Message = { to: string; subject: string; text: string };
  const sentMail: Message[] = [];
  return {
    sentMail,
    createTransport: () => ({
      sendMail: (message: Message) => {
        sentMail.push(message);
        return Promise.resolve();
      },
      close: () => undefined,
    }),
  };
});
