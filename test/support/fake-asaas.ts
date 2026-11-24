import { randomUUID } from 'crypto';
import {
  AsaasClient,
  AsaasPayment,
  AsaasRequestError,
  StaticPixQr,
} from '../../src/payments/asaas.client';
import { EnvironmentService } from '../../src/infrastructure/environment/environment.service';

type CreatedQr = StaticPixQr & {
  reservationId: string;
  amountCents: number;
  description: string;
};

export class FakeAsaasClient implements Pick<AsaasClient, keyof AsaasClient> {
  readonly qrCodes = new Map<string, CreatedQr>();
  readonly deleted: string[] = [];
  readonly refunded: string[] = [];
  readonly payments = new Map<string, AsaasPayment>();
  failQrCreation = false;
  failGetPayment = false;
  failRefund = false;
  private readonly tokenValidator = new AsaasClient(new EnvironmentService());

  createStaticPixQr(input: {
    reservationId: string;
    amountCents: number;
    description: string;
  }): Promise<StaticPixQr> {
    if (this.failQrCreation) {
      return Promise.reject(new AsaasRequestError(500, 'Asaas indisponível'));
    }
    const id = `qr-${randomUUID()}`;
    const qr = { id, payload: `pix-payload-${id}`, encodedImage: 'aW1hZ2Vt' };
    this.qrCodes.set(id, { ...qr, ...input });
    return Promise.resolve(qr);
  }

  deleteStaticPixQr(id: string): Promise<void> {
    this.deleted.push(id);
    return Promise.resolve();
  }

  getPayment(id: string): Promise<AsaasPayment> {
    if (this.failGetPayment) {
      return Promise.reject(new AsaasRequestError(503, 'Asaas indisponível'));
    }
    const payment = this.payments.get(id);
    return payment
      ? Promise.resolve(payment)
      : Promise.reject(new AsaasRequestError(404, 'Cobrança não encontrada'));
  }

  refundPayment(id: string): Promise<void> {
    if (this.failRefund) {
      return Promise.reject(new AsaasRequestError(400, 'Estorno negado'));
    }
    this.refunded.push(id);
    return Promise.resolve();
  }

  isValidWebhookToken(token: string | undefined): boolean {
    return this.tokenValidator.isValidWebhookToken(token);
  }
}
