import {
  CreateSellerPix,
  MercadoPagoPaymentsClient,
  SellerPayment,
} from '../../src/payments/mercado-pago-payments.client';
import { MercadoPagoRequestError } from '../../src/payments/mercado-pago.client';
import { FakeMercadoPagoClient } from './fake-mercado-pago';

export class FakeMercadoPagoPaymentsClient implements Pick<
  MercadoPagoPaymentsClient,
  keyof MercadoPagoPaymentsClient
> {
  readonly states = new Map<string, SellerPayment>();
  readonly requests: { operation: string; paymentId: string; token: string }[] =
    [];
  private nextId = 100000;

  constructor(private readonly legacy: FakeMercadoPagoClient) {}

  createPix(input: CreateSellerPix, token: string): Promise<SellerPayment> {
    if (this.legacy.failOrderCreation) {
      return Promise.reject(
        new MercadoPagoRequestError(503, 'Gateway indisponível'),
      );
    }
    const id = String(++this.nextId);
    const payment: SellerPayment = {
      id,
      collectorId: token.replace(/^seller-/, ''),
      applicationId: null,
      currency: 'BRL',
      status: 'pending',
      statusDetail: 'pending_waiting_transfer',
      externalReference: input.reservationId,
      amountCents: input.amountCents,
      netReceivedCents: null,
      qrCode: `pix-payload-${id}`,
      qrCodeBase64: 'aW1hZ2Vt',
    };
    this.states.set(id, payment);
    this.legacy.orders.set(id, { ...input, ...payment });
    this.requests.push({ operation: 'create', paymentId: id, token });
    return Promise.resolve(payment);
  }

  getPayment(id: string, token: string): Promise<SellerPayment> {
    this.requests.push({ operation: 'get', paymentId: id, token });
    if (this.legacy.failGetOrder) {
      return Promise.reject(
        new MercadoPagoRequestError(503, 'Gateway indisponível'),
      );
    }
    const payment = this.states.get(id);
    return payment
      ? Promise.resolve(payment)
      : Promise.reject(
          new MercadoPagoRequestError(404, 'Pagamento inexistente'),
        );
  }

  cancelPayment(id: string, token: string): Promise<void> {
    this.requests.push({ operation: 'cancel', paymentId: id, token });
    return this.legacy.cancelOrder(id);
  }

  refundPayment(id: string, token: string): Promise<void> {
    this.requests.push({ operation: 'refund', paymentId: id, token });
    return this.legacy.refundOrder(id);
  }
}
