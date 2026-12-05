import { MercadoPagoWebhookController } from './mercado-pago-webhook.controller';
import { MercadoPagoClient } from './mercado-pago.client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { PaymentsQueue } from './payments-queue';
import { Prisma } from '../generated/prisma/client';

describe('MercadoPagoWebhookController payment notifications', () => {
  const create = jest
    .fn<
      Promise<{ id: string }>,
      [{ data: Prisma.ProcessedWebhookEventCreateInput; select: { id: true } }]
    >()
    .mockResolvedValue({ id: 'event-uuid' });
  const enqueue = jest.fn();
  const validator = {
    isValidWebhookSignature: jest.fn().mockReturnValue(true),
  };
  const controller = new MercadoPagoWebhookController(
    validator as unknown as MercadoPagoClient,
    { processedWebhookEvent: { create } } as unknown as PrismaService,
    { enqueue } as unknown as PaymentsQueue,
  );
  beforeEach(() => jest.clearAllMocks());
  const event = (id: number, action = 'payment.updated') => ({
    id,
    action,
    type: 'payment',
    user_id: 42,
    data: { id: '123' },
  });
  it('persists the seller, resource type and unique notification id before enqueueing', async () => {
    await controller.receive('sig', 'request', { 'data.id': '123' }, event(1));
    expect(create.mock.calls[0][0].data).toMatchObject({
      externalEventId: 'payment:42:1',
      resourceType: 'PAYMENT',
      sellerId: '42',
      externalPaymentId: '123',
    });
    expect(enqueue).toHaveBeenCalledWith('event-uuid');
  });
  it('does not collapse distinct updates of the same payment', async () => {
    await controller.receive('sig', 'request', { 'data.id': '123' }, event(1));
    await controller.receive('sig', 'request', { 'data.id': '123' }, event(2));
    expect(create.mock.calls[0][0].data.externalEventId).not.toEqual(
      create.mock.calls[1][0].data.externalEventId,
    );
  });
  it('rejects missing seller and mismatched resource ids without persistence', async () => {
    await expect(
      controller.receive(
        'sig',
        'request',
        { 'data.id': '123' },
        { ...event(1), user_id: undefined },
      ),
    ).rejects.toThrow();
    await expect(
      controller.receive('sig', 'request', { 'data.id': '999' }, event(1)),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
});
