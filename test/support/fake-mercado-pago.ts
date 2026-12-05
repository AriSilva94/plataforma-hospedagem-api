import { randomUUID } from 'crypto';
import { EnvironmentService } from '../../src/infrastructure/environment/environment.service';
import {
  MercadoPagoClient,
  MercadoPagoOrder,
  MercadoPagoRequestError,
  PixOrder,
  WebhookSignatureInput,
} from '../../src/payments/mercado-pago.client';

type CreatedOrder = PixOrder & {
  reservationId: string;
  amountCents: number;
  description: string;
  payerEmail: string;
  payerFirstName: string;
};

export class FakeMercadoPagoClient implements Pick<
  MercadoPagoClient,
  keyof MercadoPagoClient
> {
  readonly orders = new Map<string, CreatedOrder>();
  readonly cancelled: string[] = [];
  readonly refunded: string[] = [];
  readonly failCancelIds = new Set<string>();
  readonly orderStates = new Map<string, MercadoPagoOrder>();
  failOrderCreation = false;
  failGetOrder = false;
  refundError: Error | null = null;
  private readonly signatureValidator = new MercadoPagoClient(
    new EnvironmentService(),
  );

  createPixOrder(input: {
    reservationId: string;
    amountCents: number;
    description: string;
    payerEmail: string;
    payerFirstName: string;
  }): Promise<PixOrder> {
    if (this.failOrderCreation) {
      return Promise.reject(
        new MercadoPagoRequestError(500, 'Mercado Pago indisponível'),
      );
    }
    const id = `ORD${randomUUID().replace(/-/g, '').toUpperCase()}`;
    const order = { id, qrCode: `pix-payload-${id}`, qrCodeBase64: 'aW1hZ2Vt' };
    this.orders.set(id, { ...order, ...input });
    return Promise.resolve(order);
  }

  cancelOrder(id: string): Promise<void> {
    if (this.failCancelIds.has(id)) {
      return Promise.reject(
        new MercadoPagoRequestError(503, 'Mercado Pago indisponível'),
      );
    }
    this.cancelled.push(id);
    return Promise.resolve();
  }

  getOrder(id: string): Promise<MercadoPagoOrder> {
    if (this.failGetOrder) {
      return Promise.reject(
        new MercadoPagoRequestError(503, 'Mercado Pago indisponível'),
      );
    }
    const order = this.orderStates.get(id);
    return order
      ? Promise.resolve(order)
      : Promise.reject(new MercadoPagoRequestError(404, 'order_not_found'));
  }

  refundOrder(id: string): Promise<void> {
    if (this.refundError) {
      return Promise.reject(this.refundError);
    }
    this.refunded.push(id);
    return Promise.resolve();
  }

  isValidWebhookSignature(input: WebhookSignatureInput): boolean {
    return this.signatureValidator.isValidWebhookSignature(input);
  }
}
