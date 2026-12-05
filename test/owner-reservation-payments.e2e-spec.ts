import { INestApplication } from '@nestjs/common';
import { createHmac, randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { todayInSaoPaulo } from '../src/availability/availability-rules';
import {
  GenderIdentity,
  OwnerPaymentConnectionStatus,
  PaymentStatus,
  ReservationActor,
  ReservationStatus,
  WebhookEventStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { PaymentProcessor } from '../src/payments/payment-processor.service';
import { PaymentRecoveryService } from '../src/payments/payment-recovery.service';
import { PaymentsQueue } from '../src/payments/payments-queue';
import { RefundReason } from '../src/payments/payment-refund-reasons';
import { SellerPayment } from '../src/payments/mercado-pago-payments.client';
import { OwnerPaymentsService } from '../src/owner-payments/owner-payments.service';
import {
  TestAccounts,
  connectTestOwner,
  createE2eApp,
  publishProperty,
} from './support/e2e';
import { FakeMercadoPagoPaymentsClient } from './support/fake-mercado-pago-payments';

type Account = { id: string; cookie: string };
type Booking = {
  id: string;
  paymentOrderId: string;
  sellerId: string;
  totalCents: number;
};
const day = (offset: number) => {
  const date = new Date(`${todayInSaoPaulo()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};

describe('Reserva com recebimento do proprietário (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let sellerPayments: FakeMercadoPagoPaymentsClient;
  let processor: PaymentProcessor;
  let accounts: TestAccounts;
  let owner: Account;
  let roomId: string;
  let offset = 20;
  let eventNumber = 900000;
  const paymentIds: string[] = [];

  beforeAll(async () => {
    ({ app, prisma, sellerPayments } = await createE2eApp());
    processor = app.get(PaymentProcessor);
    accounts = new TestAccounts(app, 'owner-reservation-payments');
    owner = await accounts.create(['OWNER']);
    ({ roomId } = await publishProperty(app, owner.cookie));
  });

  afterAll(async () => {
    try {
      await prisma.processedWebhookEvent.deleteMany({
        where: { externalPaymentId: { in: paymentIds } },
      });
      await accounts.removeAll();
    } finally {
      await app.close();
    }
  });

  async function guest() {
    const account = await accounts.create(['GUEST']);
    await prisma.guestProfile.update({
      where: { userId: account.id },
      data: { genderIdentity: GenderIdentity.WOMAN },
    });
    return account;
  }

  async function reserve(
    targetRoomId = roomId,
    targetOwner = owner,
  ): Promise<Booking> {
    const account = await guest();
    const start = (offset += 3);
    const response = await request(app.getHttpServer())
      .post('/reservations')
      .set('Cookie', account.cookie)
      .send({
        roomId: targetRoomId,
        checkIn: day(start),
        checkOut: day(start + 2),
        guests: 1,
      })
      .expect(201);
    const { id } = response.body as { id: string };
    const stored = await prisma.reservation.findUniqueOrThrow({
      where: { id },
      include: { paymentConnection: true },
    });
    const connection = await prisma.ownerPaymentConnection.findFirstOrThrow({
      where: {
        ownerProfile: { userId: targetOwner.id },
        status: OwnerPaymentConnectionStatus.CONNECTED,
      },
    });
    expect(stored.paymentResource).toBe('PAYMENT');
    expect(stored.paymentConnectionId).toBe(connection.id);
    expect(stored.paymentOrderId).not.toBeNull();
    const paymentOrderId = stored.paymentOrderId as string;
    paymentIds.push(paymentOrderId);
    return {
      id,
      paymentOrderId,
      sellerId: connection.sellerId,
      totalCents: stored.totalCents,
    };
  }

  function changePayment(booking: Booking, changes: Partial<SellerPayment>) {
    const payment = sellerPayments.states.get(booking.paymentOrderId);
    if (!payment) throw new Error('Pagamento de teste não encontrado.');
    sellerPayments.states.set(booking.paymentOrderId, {
      ...payment,
      ...changes,
    });
  }

  async function notify(
    booking: Booking,
    action: string,
    eventId = ++eventNumber,
    sellerId = booking.sellerId,
  ) {
    const requestId = randomUUID();
    const ts = String(Date.now());
    const manifest = `id:${booking.paymentOrderId};request-id:${requestId};ts:${ts};`;
    const v1 = createHmac(
      'sha256',
      process.env.MERCADO_PAGO_WEBHOOK_SECRET ?? '',
    )
      .update(manifest)
      .digest('hex');
    await request(app.getHttpServer())
      .post(
        `/webhooks/mercado-pago?data.id=${booking.paymentOrderId}&type=payment`,
      )
      .set('x-signature', `ts=${ts},v1=${v1}`)
      .set('x-request-id', requestId)
      .send({
        id: eventId,
        type: 'payment',
        action,
        user_id: Number(sellerId),
        data: { id: booking.paymentOrderId },
      })
      .expect(200);
    const event = await prisma.processedWebhookEvent.findFirstOrThrow({
      where: { externalPaymentId: booking.paymentOrderId, eventType: action },
      orderBy: { receivedAt: 'desc' },
    });
    return { event, eventId };
  }

  it('reserva com credencial de vendedor de teste validada sem OAuth e bloqueia produção', async () => {
    const testOwner = await accounts.create(['OWNER'], 'Vendedor teste', false);
    const property = await publishProperty(app, testOwner.cookie);
    const sellerId = String(2000000000 + Math.floor(Math.random() * 900000000));
    const identity = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: Number(sellerId),
            site_id: 'MLB',
            tags: ['test_user'],
          }),
          { status: 200 },
        ),
      ),
    );
    try {
      await app
        .get(OwnerPaymentsService)
        .bindTestCredential(testOwner.id, sellerId, `seller-${sellerId}`);
      await app
        .get(OwnerPaymentsService)
        .bindTestCredential(testOwner.id, sellerId, `seller-${sellerId}`);
      const otherOwner = await accounts.create(
        ['OWNER'],
        'Outro proprietário',
        false,
      );
      await expect(
        app
          .get(OwnerPaymentsService)
          .bindTestCredential(otherOwner.id, sellerId, `seller-${sellerId}`),
      ).rejects.toThrow();
    } finally {
      identity.mockRestore();
    }
    const booking = await reserve(property.roomId, testOwner);
    const connection = await prisma.ownerPaymentConnection.findUniqueOrThrow({
      where: { sellerId },
    });
    expect(connection.source).toBe('TEST_CREDENTIAL');
    expect(connection.refreshTokenEncrypted).toBeNull();
    expect(booking.sellerId).toBe(sellerId);
    changePayment(booking, { status: 'approved', statusDetail: 'accredited' });
    const { event } = await notify(booking, 'payment.updated');
    await processor.handleEvent(event.id);
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.CONFIRMED);
    const oldMode = process.env.MERCADO_PAGO_TEST_MODE;
    process.env.MERCADO_PAGO_TEST_MODE = 'false';
    try {
      await expect(
        app.get(OwnerPaymentsService).getAccessToken(connection.id),
      ).rejects.toThrow();
      await expect(
        app.get(OwnerPaymentsService).getConnectionForOwner(testOwner.id),
      ).rejects.toThrow();
    } finally {
      process.env.MERCADO_PAGO_TEST_MODE = oldMode;
    }
  });

  it('não segura datas nem gera pagamento quando o proprietário não conectou a conta', async () => {
    const disconnected = await accounts.create(['OWNER'], 'Sem conexão', false);
    const property = await publishProperty(app, disconnected.cookie);
    const account = await guest();
    const callsBefore = sellerPayments.requests.length;
    await request(app.getHttpServer())
      .post('/reservations')
      .set('Cookie', account.cookie)
      .send({
        roomId: property.roomId,
        checkIn: day(5),
        checkOut: day(7),
        guests: 1,
      })
      .expect(409);
    expect(
      await prisma.reservation.count({ where: { roomId: property.roomId } }),
    ).toBe(0);
    expect(sellerPayments.requests).toHaveLength(callsBefore);
  });

  it('desconecta a conta, cancela as reservas pendentes com o token antigo e bloqueia novas reservas até outra conexão', async () => {
    const leaving = await accounts.create(['OWNER'], 'Troca de conta');
    const property = await publishProperty(app, leaving.cookie);
    const pending = await reserve(property.roomId, leaving);
    const http = () => request(app.getHttpServer());

    await http()
      .delete('/owner/payment-connection')
      .set('Cookie', leaving.cookie)
      .expect(204);

    expect(
      await prisma.reservation.findUniqueOrThrow({
        where: { id: pending.id },
      }),
    ).toMatchObject({
      status: ReservationStatus.CANCELLED,
      cancelledBy: ReservationActor.OWNER,
    });
    expect(sellerPayments.requests).toContainEqual({
      operation: 'cancel',
      paymentId: pending.paymentOrderId,
      token: `seller-${pending.sellerId}`,
    });
    expect(
      await prisma.notification.count({
        where: { reservationId: pending.id, type: 'RESERVATION_CANCELLED' },
      }),
    ).toBe(1);
    const previous = await prisma.ownerPaymentConnection.findUniqueOrThrow({
      where: { sellerId: pending.sellerId },
    });
    expect(previous.status).toBe(OwnerPaymentConnectionStatus.DISCONNECTED);
    await expect(
      app.get(OwnerPaymentsService).getAccessToken(previous.id),
    ).resolves.toBe(`seller-${pending.sellerId}`);
    const status = await http()
      .get('/owner/payment-connection')
      .set('Cookie', leaving.cookie)
      .expect(200);
    expect(status.body).toMatchObject({ status: 'NOT_CONNECTED' });
    await http()
      .delete('/owner/payment-connection')
      .set('Cookie', leaving.cookie)
      .expect(404);

    const account = await guest();
    await http()
      .post('/reservations')
      .set('Cookie', account.cookie)
      .send({
        roomId: property.roomId,
        checkIn: day(offset + 3),
        checkOut: day(offset + 5),
        guests: 1,
      })
      .expect(409);

    await connectTestOwner(app, leaving.id);
    const next = await reserve(property.roomId, leaving);
    expect(next.sellerId).not.toBe(pending.sellerId);
  });

  it('mostra ao proprietário o valor líquido recebido do Mercado Pago após a confirmação', async () => {
    const booking = await reserve();
    const pending = await request(app.getHttpServer())
      .get('/owner/reservations')
      .set('Cookie', owner.cookie)
      .expect(200);
    const listed = (
      pending.body as { items: { id: string; netReceivedCents: unknown }[] }
    ).items.find(({ id }) => id === booking.id);
    expect(listed?.netReceivedCents).toBeNull();
    const netReceivedCents = booking.totalCents - 149;
    changePayment(booking, {
      status: 'approved',
      statusDetail: 'accredited',
      netReceivedCents,
    });
    const { event } = await notify(booking, 'payment.updated');
    await processor.handleEvent(event.id);
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { externalPaymentId: booking.paymentOrderId },
      }),
    ).toMatchObject({ status: PaymentStatus.RECEIVED, netReceivedCents });
    const confirmed = await request(app.getHttpServer())
      .get('/owner/reservations')
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(
      (
        confirmed.body as { items: { id: string; netReceivedCents: unknown }[] }
      ).items.find(({ id }) => id === booking.id),
    ).toMatchObject({ netReceivedCents, totalCents: booking.totalCents });
  });

  it('cria cobranças de proprietários diferentes exclusivamente com o token do recebedor', async () => {
    const first = await reserve();
    const secondOwner = await accounts.create(['OWNER']);
    const other = await publishProperty(app, secondOwner.cookie);
    const second = await reserve(other.roomId, secondOwner);
    expect(first.sellerId).not.toBe(second.sellerId);
    expect(sellerPayments.requests).toContainEqual({
      operation: 'create',
      paymentId: first.paymentOrderId,
      token: `seller-${first.sellerId}`,
    });
    expect(sellerPayments.requests).toContainEqual({
      operation: 'create',
      paymentId: second.paymentOrderId,
      token: `seller-${second.sellerId}`,
    });
  });

  it('processa atualizações distintas do mesmo pagamento e confirma apenas após consulta aprovada', async () => {
    const booking = await reserve();
    const created = await notify(booking, 'payment.created');
    await processor.handleEvent(created.event.id);
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.AWAITING_PAYMENT);
    const stillPending = await notify(booking, 'payment.updated');
    await processor.handleEvent(stillPending.event.id);
    changePayment(booking, { status: 'approved', statusDetail: 'accredited' });
    const approved = await notify(booking, 'payment.updated');
    expect(approved.event.id).not.toBe(stillPending.event.id);
    await processor.handleEvent(approved.event.id);
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.CONFIRMED);
    expect(sellerPayments.requests).toContainEqual({
      operation: 'get',
      paymentId: booking.paymentOrderId,
      token: `seller-${booking.sellerId}`,
    });
    await notify(booking, 'payment.updated', approved.eventId);
    await processor.handleEvent(approved.event.id);
    expect(
      await prisma.payment.count({
        where: { reservationId: booking.id, status: PaymentStatus.RECEIVED },
      }),
    ).toBe(1);
    expect(
      await prisma.notification.count({ where: { reservationId: booking.id } }),
    ).toBe(2);
  });

  it.each([
    { collectorId: '999999' },
    { externalReference: randomUUID() },
    { currency: 'USD' },
  ])(
    'recusa pagamento incompatível sem confirmar a reserva: %p',
    async (changes) => {
      const booking = await reserve();
      changePayment(booking, {
        status: 'approved',
        statusDetail: 'accredited',
        ...changes,
      });
      const { event } = await notify(booking, 'payment.updated');
      await expect(processor.handleEvent(event.id)).rejects.toThrow();
      expect(
        (
          await prisma.reservation.findUniqueOrThrow({
            where: { id: booking.id },
          })
        ).status,
      ).toBe(ReservationStatus.AWAITING_PAYMENT);
      expect(
        (
          await prisma.processedWebhookEvent.findUniqueOrThrow({
            where: { id: event.id },
          })
        ).status,
      ).toBe(WebhookEventStatus.FAILED);
      expect(
        await prisma.payment.count({ where: { reservationId: booking.id } }),
      ).toBe(0);
    },
  );

  it('recusa o vendedor forjado no webhook antes de consultar outra conta', async () => {
    const booking = await reserve();
    changePayment(booking, { status: 'approved', statusDetail: 'accredited' });
    const before = sellerPayments.requests.length;
    const { event } = await notify(
      booking,
      'payment.updated',
      undefined,
      '999999',
    );
    await expect(processor.handleEvent(event.id)).rejects.toThrow();
    expect(sellerPayments.requests).toHaveLength(before);
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.AWAITING_PAYMENT);
  });

  it('estorna valor divergente na conta do proprietário e confirma o reembolso pelo gateway', async () => {
    const booking = await reserve();
    changePayment(booking, {
      status: 'approved',
      statusDetail: 'accredited',
      amountCents: booking.totalCents + 100,
    });
    const approved = await notify(booking, 'payment.updated');
    await processor.handleEvent(approved.event.id);
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { externalPaymentId: booking.paymentOrderId },
      }),
    ).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.AMOUNT_MISMATCH,
    });
    expect(sellerPayments.requests).toContainEqual({
      operation: 'refund',
      paymentId: booking.paymentOrderId,
      token: `seller-${booking.sellerId}`,
    });
    changePayment(booking, { status: 'refunded', statusDetail: 'refunded' });
    const refunded = await notify(booking, 'payment.updated');
    await processor.handleEvent(refunded.event.id);
    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { externalPaymentId: booking.paymentOrderId },
        })
      ).status,
    ).toBe(PaymentStatus.REFUNDED);
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.AWAITING_PAYMENT);
  });

  it('recupera confirmação sem webhook e não duplica o evento da mesma janela', async () => {
    const booking = await reserve();
    changePayment(booking, { status: 'approved', statusDetail: 'accredited' });
    const queue = jest
      .spyOn(app.get(PaymentsQueue), 'enqueue')
      .mockResolvedValue();
    const now = new Date(Date.now() + 6 * 60 * 1000);
    try {
      await app.get(PaymentRecoveryService).recover(now);
      const event = await prisma.processedWebhookEvent.findFirstOrThrow({
        where: {
          externalPaymentId: booking.paymentOrderId,
          externalEventId: { startsWith: 'reconcile:' },
        },
      });
      expect(event).toMatchObject({
        resourceType: 'PAYMENT',
        sellerId: booking.sellerId,
      });
      expect(queue).toHaveBeenCalledWith(event.id);
      await processor.handleEvent(event.id);
      expect(
        (
          await prisma.reservation.findUniqueOrThrow({
            where: { id: booking.id },
          })
        ).status,
      ).toBe(ReservationStatus.CONFIRMED);
      queue.mockClear();
      await app.get(PaymentRecoveryService).recover(now);
      expect(queue.mock.calls.flat()).not.toContain(event.id);
      expect(
        await prisma.payment.count({ where: { reservationId: booking.id } }),
      ).toBe(1);
    } finally {
      queue.mockRestore();
    }
  });

  it('reenfileira eventos persistidos RECEIVED e FAILED antigos', async () => {
    const receivedBooking = await reserve();
    const failedBooking = await reserve();
    const received = await notify(receivedBooking, 'payment.updated');
    const failed = await notify(failedBooking, 'payment.updated');
    await prisma.processedWebhookEvent.update({
      where: { id: failed.event.id },
      data: { status: WebhookEventStatus.FAILED },
    });
    const queue = jest
      .spyOn(app.get(PaymentsQueue), 'enqueue')
      .mockResolvedValue();
    try {
      await app
        .get(PaymentRecoveryService)
        .recover(new Date(Date.now() + 6 * 60 * 1000));
      expect(queue).toHaveBeenCalledWith(received.event.id);
      expect(queue).toHaveBeenCalledWith(failed.event.id);
    } finally {
      queue.mockRestore();
    }
  });

  it('estorna segundo pagamento de uma reserva sem creditar a conta da plataforma', async () => {
    const booking = await reserve();
    changePayment(booking, { status: 'approved', statusDetail: 'accredited' });
    const approved = await notify(booking, 'payment.updated');
    await processor.handleEvent(approved.event.id);
    const original = sellerPayments.states.get(booking.paymentOrderId);
    if (!original) throw new Error('Pagamento original não encontrado.');
    const duplicateId = String(800000 + ++eventNumber);
    paymentIds.push(duplicateId);
    sellerPayments.states.set(duplicateId, { ...original, id: duplicateId });
    const duplicate = await notify(
      { ...booking, paymentOrderId: duplicateId },
      'payment.updated',
    );
    await processor.handleEvent(duplicate.event.id);
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { externalPaymentId: duplicateId },
      }),
    ).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.DUPLICATE_PAYMENT,
    });
    expect(sellerPayments.requests).toContainEqual({
      operation: 'refund',
      paymentId: duplicateId,
      token: `seller-${booking.sellerId}`,
    });
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.CONFIRMED);
  });

  it('reconcilia resposta de criação perdida pela referência e estorna reserva cancelada', async () => {
    const booking = await reserve();
    await prisma.reservation.update({
      where: { id: booking.id },
      data: { paymentOrderId: null, status: ReservationStatus.CANCELLED },
    });
    changePayment(booking, { status: 'approved', statusDetail: 'accredited' });
    const { event } = await notify(booking, 'payment.updated');
    await processor.handleEvent(event.id);
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { externalPaymentId: booking.paymentOrderId },
      }),
    ).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.RESERVATION_CLOSED,
    });
    expect(sellerPayments.requests).toContainEqual({
      operation: 'refund',
      paymentId: booking.paymentOrderId,
      token: `seller-${booking.sellerId}`,
    });
    expect(
      (
        await prisma.reservation.findUniqueOrThrow({
          where: { id: booking.id },
        })
      ).status,
    ).toBe(ReservationStatus.CANCELLED);
  });
});
