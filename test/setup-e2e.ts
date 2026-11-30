import { randomUUID } from 'crypto';

const runId = randomUUID();

process.env.THROTTLE_KEY_PREFIX = `e2e:${runId}`;
process.env.QUEUE_PREFIX = `e2e-queue:${runId}`;
process.env.ASAAS_API_URL = 'https://asaas.invalid';
process.env.ASAAS_API_KEY = 'e2e-asaas-api-key';
process.env.ASAAS_PIX_ADDRESS_KEY = 'e2e-pix-address-key';
process.env.ASAAS_WEBHOOK_TOKEN = 'e2e-asaas-webhook-token-32-chars-minimum';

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
