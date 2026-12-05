import { PaymentRecoveryService } from './payment-recovery.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { PaymentsQueue } from './payments-queue';
import { Prisma } from '../generated/prisma/client';

describe('PaymentRecoveryService', () => {
  it('requeues durable failed events and creates reconciliation events with the persisted seller', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined);
    const upsert = jest
      .fn<
        Promise<{ id: string; status: string }>,
        [
          {
            where: { externalEventId: string };
            update: object;
            create: Prisma.ProcessedWebhookEventCreateInput;
            select: { id: true; status: true };
          },
        ]
      >()
      .mockResolvedValue({ id: 'reconcile-event', status: 'RECEIVED' });
    const database = {
      processedWebhookEvent: {
        findMany: jest.fn().mockResolvedValue([{ id: 'failed-event' }]),
        upsert,
      },
      reservation: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'reservation',
            paymentOrderId: '123',
            paymentResource: 'PAYMENT',
            paymentConnection: { sellerId: '42' },
            payments: [],
          },
        ]),
      },
    };
    const service = new PaymentRecoveryService(
      database as unknown as PrismaService,
      { enqueue } as unknown as PaymentsQueue,
    );
    await service.recover();
    expect(enqueue).toHaveBeenCalledWith('failed-event');
    expect(upsert.mock.calls[0][0].create).toMatchObject({
      externalPaymentId: '123',
      resourceType: 'PAYMENT',
      sellerId: '42',
      eventType: 'payment.updated',
    });
    expect(enqueue).toHaveBeenCalledWith('reconcile-event');
  });
  it('advances beyond a full batch instead of retrying only the first 100 records forever', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce(
        Array.from({ length: 100 }, (_, n) => ({ id: `event-${n}` })),
      )
      .mockResolvedValue([]);
    const database = {
      processedWebhookEvent: { findMany },
      reservation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new PaymentRecoveryService(
      database as unknown as PrismaService,
      { enqueue: jest.fn() } as unknown as PaymentsQueue,
    );
    await service.recover();
    await service.recover();
    const lastCall = findMany.mock.lastCall as
      [{ where: { id: { gt: string } } }] | undefined;
    expect(lastCall?.[0].where.id).toEqual({ gt: 'event-99' });
  });
});
