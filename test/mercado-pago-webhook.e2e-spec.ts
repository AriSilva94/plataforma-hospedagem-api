import { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { createHmac, randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  toDbDate,
  todayInSaoPaulo,
} from '../src/availability/availability-rules';
import {
  NotificationType,
  PaymentStatus,
  Prisma,
  PropertyStatus,
  ReservationStatus,
  RoomStatus,
  UserStatus,
  WebhookEventStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import {
  MercadoPagoOrderStatus,
  MercadoPagoOrderStatusDetail,
  MercadoPagoRequestError,
} from '../src/payments/mercado-pago.client';
import { PaymentProcessor } from '../src/payments/payment-processor.service';
import { RefundReason } from '../src/payments/payment-refund-reasons';
import { TestAccounts, createE2eApp, publishProperty } from './support/e2e';
import { FakeMercadoPagoClient } from './support/fake-mercado-pago';

const NIGHTLY_CENTS = 15000;
const NIGHTS = 2;
const TOTAL_CENTS = NIGHTLY_CENTS * NIGHTS;

const PROCESSED = 'order.processed';
const REFUNDED = 'order.refunded';

const newOrderId = () => `ORD${randomUUID().replace(/-/g, '').toUpperCase()}`;

const addDays = (date: string, days: number): string => {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};

describe('Webhook do Mercado Pago (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mercadoPago: FakeMercadoPagoClient;
  let processor: PaymentProcessor;
  let accounts: TestAccounts;
  let ownerId: string;
  let guestId: string;
  let guestProfileId: string;
  let roomId: string;
  let propertyId: string;
  let nextOffset = 30;
  const secret = process.env.MERCADO_PAGO_WEBHOOK_SECRET ?? '';
  const eventIds: string[] = [];
  const paymentIds: string[] = [];

  beforeAll(async () => {
    ({ app, prisma, mercadoPago } = await createE2eApp());
    processor = app.get(PaymentProcessor);
    accounts = new TestAccounts(app, 'mercado-pago-webhook');
    const owner = await accounts.create(['OWNER'], 'Dona de teste');
    ownerId = owner.id;
    ({ roomId, propertyId } = await publishProperty(app, owner.cookie));
    const guest = await accounts.create(['GUEST'], 'Hóspede de teste');
    guestId = guest.id;
    guestProfileId = (
      await prisma.guestProfile.findUniqueOrThrow({
        where: { userId: guest.id },
      })
    ).id;
  });

  afterEach(() => {
    mercadoPago.failGetOrder = false;
    mercadoPago.refundError = null;
  });

  afterAll(async () => {
    await prisma.processedWebhookEvent.deleteMany({
      where: { externalEventId: { in: eventIds } },
    });
    await prisma.payment.deleteMany({
      where: { externalPaymentId: { in: paymentIds } },
    });
    await accounts.removeAll();
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  const eventKey = (orderId: string, action: string) => {
    const id = `${orderId}:${action}`;
    eventIds.push(id);
    return id;
  };

  async function reservation(
    status: ReservationStatus,
    offset = (nextOffset += 5),
    client: Prisma.TransactionClient = prisma,
  ) {
    const checkIn = addDays(todayInSaoPaulo(), offset);
    return client.reservation.create({
      data: {
        roomId,
        guestProfileId,
        status,
        checkIn: toDbDate(checkIn),
        checkOut: toDbDate(addDays(checkIn, NIGHTS)),
        guests: 1,
        nightlyPriceCents: NIGHTLY_CENTS,
        totalCents: TOTAL_CENTS,
        holdExpiresAt: new Date(),
        paymentOrderId: newOrderId(),
      },
    });
  }

  function mpOrder(
    id: string,
    externalReference: string | null,
    paidReais = TOTAL_CENTS / 100,
    status: string = MercadoPagoOrderStatus.PROCESSED,
    statusDetail: string = MercadoPagoOrderStatusDetail.ACCREDITED,
  ) {
    paymentIds.push(id);
    mercadoPago.orderStates.set(id, {
      id,
      status,
      statusDetail,
      externalReference,
      totalPaidAmount: paidReais.toFixed(2),
    });
    return id;
  }

  const paidOrder = (
    booking: { id: string; paymentOrderId: string | null },
    paidReais?: number,
  ) => mpOrder(booking.paymentOrderId ?? newOrderId(), booking.id, paidReais);

  function setOrderStatus(id: string, status: string, statusDetail: string) {
    const order = mercadoPago.orderStates.get(id);
    if (order) {
      mercadoPago.orderStates.set(id, { ...order, status, statusDetail });
    }
  }

  async function stuckRefund(status: string, statusDetail: string) {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const orderId = mpOrder(
      booking.paymentOrderId as string,
      booking.id,
      TOTAL_CENTS / 100,
      status,
      statusDetail,
    );
    await prisma.payment.create({
      data: {
        externalPaymentId: orderId,
        reservationId: booking.id,
        amountCents: TOTAL_CENTS,
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.RESERVATION_CLOSED,
      },
    });
    return orderId;
  }

  const refundCalls = (id: string) =>
    mercadoPago.refunded.filter((refunded) => refunded === id).length;

  const sign = (dataId: string | null, requestId: string, key = secret) => {
    const ts = String(Date.now());
    const manifest = `${dataId ? `id:${dataId.toLowerCase()};` : ''}request-id:${requestId};ts:${ts};`;
    const v1 = createHmac('sha256', key).update(manifest).digest('hex');
    return `ts=${ts},v1=${v1}`;
  };

  const post = (
    body: unknown,
    dataId: string | null,
    signature: string | null = 'valid',
  ) => {
    const requestId = randomUUID();
    const query = dataId ? `?data.id=${dataId}&type=order` : '';
    const call = http()
      .post(`/webhooks/mercado-pago${query}`)
      .set('x-request-id', requestId);
    if (signature === null) {
      return call.send(body as object);
    }
    return call
      .set(
        'x-signature',
        signature === 'valid' ? sign(dataId, requestId) : signature,
      )
      .send(body as object);
  };

  const notification = (action: string, orderId: string) => ({
    action,
    api_version: 'v1',
    type: 'order',
    data: { id: orderId, status: 'processed', total_paid_amount: '1.00' },
  });

  async function deliver(action: string, orderId: string) {
    const response = await post(notification(action, orderId), orderId);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: true });
    const row = await prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { externalEventId: eventKey(orderId, action) },
    });
    return row.id;
  }

  async function processEvent(action: string, orderId: string) {
    const id = await deliver(action, orderId);
    await processor.handleEvent(id);
    return prisma.processedWebhookEvent.findUniqueOrThrow({ where: { id } });
  }

  const paymentRow = (externalPaymentId: string) =>
    prisma.payment.findUniqueOrThrow({ where: { externalPaymentId } });

  const reservationStatus = async (id: string) =>
    (await prisma.reservation.findUniqueOrThrow({ where: { id } })).status;

  const notificationsOf = (reservationId: string) =>
    prisma.notification.findMany({
      where: { reservationId },
      select: { userId: true, type: true },
    });

  it('rejeita assinatura ausente, errada ou de outro recurso sem gravar nada', async () => {
    const orderId = newOrderId();
    const body = notification(PROCESSED, orderId);
    const requestId = randomUUID();

    await post(body, orderId, null).expect(401);
    await post(body, orderId, sign(orderId, requestId, 'outro-segredo')).expect(
      401,
    );
    await post(body, orderId, sign(newOrderId(), randomUUID())).expect(401);
    await post(body, orderId, 'ts=1,v1=abc').expect(401);

    expect(
      await prisma.processedWebhookEvent.count({
        where: { externalEventId: eventKey(orderId, PROCESSED) },
      }),
    ).toBe(0);
  });

  it('rejeita corpo malformado com 400 sem gravar nada', async () => {
    const orderId = newOrderId();

    await post({ type: 'order', data: { id: orderId } }, orderId).expect(400);
    await post(notification(PROCESSED, orderId), null).expect(400);
    await post([], orderId).expect(400);

    expect(
      await prisma.processedWebhookEvent.count({
        where: { externalEventId: eventKey(orderId, PROCESSED) },
      }),
    ).toBe(0);
  });

  it('confirma a reserva e notifica hóspede e proprietário', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking);

    const event = await processEvent(PROCESSED, paymentId);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect(event.processedAt).not.toBeNull();
    const stored = await prisma.reservation.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(stored.status).toBe(ReservationStatus.CONFIRMED);
    expect(stored.confirmedAt).not.toBeNull();
    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.RECEIVED,
      reservationId: booking.id,
      amountCents: TOTAL_CENTS,
      refundReason: null,
    });
    expect(await notificationsOf(booking.id)).toEqual(
      expect.arrayContaining([
        { userId: guestId, type: NotificationType.RESERVATION_CONFIRMED },
        { userId: ownerId, type: NotificationType.RESERVATION_RECEIVED },
      ]),
    );
    expect(await notificationsOf(booking.id)).toHaveLength(2);
  });

  it('ignora os dados do corpo e usa a order consultada no Mercado Pago', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking);

    await processEvent(PROCESSED, paymentId);

    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CONFIRMED,
    );
    expect(mercadoPago.refunded).not.toContain(paymentId);
  });

  it('processa evento duplicado uma única vez', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking);
    const eventId = eventKey(paymentId, PROCESSED);

    const first = await deliver(PROCESSED, paymentId);
    const second = await deliver(PROCESSED, paymentId);
    await processor.handleEvent(first);
    await processor.handleEvent(second);
    await deliver(PROCESSED, paymentId);

    expect(first).toBe(second);
    expect(
      await prisma.processedWebhookEvent.count({
        where: { externalEventId: eventId },
      }),
    ).toBe(1);
    expect(
      await prisma.payment.count({ where: { reservationId: booking.id } }),
    ).toBe(1);
    expect(await notificationsOf(booking.id)).toHaveLength(2);
    expect(mercadoPago.refunded).not.toContain(paymentId);
  });

  it('responde 5xx quando não consegue enfileirar e reenfileira na reentrega', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking);
    const eventId = eventKey(paymentId, PROCESSED);
    const body = notification(PROCESSED, paymentId);
    const failing = jest
      .spyOn(Queue.prototype, 'add')
      .mockRejectedValueOnce(new Error('Redis indisponível'));

    try {
      const failed = await post(body, paymentId);
      expect(failed.status).toBeGreaterThanOrEqual(500);
    } finally {
      failing.mockRestore();
    }
    const row = await prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { externalEventId: eventId },
    });
    expect(row.status).toBe(WebhookEventStatus.RECEIVED);

    const enqueued = jest.spyOn(Queue.prototype, 'add');
    try {
      await post(body, paymentId).expect(200);
      expect(enqueued).toHaveBeenCalledWith(
        expect.anything(),
        { eventId: row.id },
        expect.objectContaining({ jobId: row.id }),
      );
    } finally {
      enqueued.mockRestore();
    }
    expect(
      await prisma.processedWebhookEvent.count({
        where: { externalEventId: eventId },
      }),
    ).toBe(1);
  });

  it('estorna quando o valor consultado é diferente do total', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking, 10);

    await processEvent(PROCESSED, paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.AMOUNT_MISMATCH,
      amountCents: 1000,
    });
    expect(mercadoPago.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.AWAITING_PAYMENT,
    );
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('confirma pagamento tardio de reserva expirada com datas livres', async () => {
    const booking = await reservation(ReservationStatus.EXPIRED);
    const paymentId = paidOrder(booking);

    await processEvent(PROCESSED, paymentId);

    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CONFIRMED,
    );
    expect((await paymentRow(paymentId)).status).toBe(PaymentStatus.RECEIVED);
    expect(await notificationsOf(booking.id)).toHaveLength(2);
  });

  it.each([RoomStatus.UNAVAILABLE, RoomStatus.INACTIVE])(
    'estorna pagamento tardio quando o quarto está %s',
    async (roomStatus) => {
      const booking = await reservation(ReservationStatus.EXPIRED);
      const paymentId = paidOrder(booking);
      await prisma.room.update({
        where: { id: roomId },
        data: { status: roomStatus },
      });

      try {
        await processEvent(PROCESSED, paymentId);
      } finally {
        await prisma.room.update({
          where: { id: roomId },
          data: { status: RoomStatus.AVAILABLE },
        });
      }

      expect(await paymentRow(paymentId)).toMatchObject({
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.ROOM_UNAVAILABLE,
      });
      expect(mercadoPago.refunded).toContain(paymentId);
      expect(await reservationStatus(booking.id)).toBe(
        ReservationStatus.EXPIRED,
      );
      expect(await notificationsOf(booking.id)).toHaveLength(0);
    },
  );

  it.each([
    [
      'o imóvel está pausado',
      () =>
        prisma.property.update({
          where: { id: propertyId },
          data: { status: PropertyStatus.UNAVAILABLE },
        }),
      () =>
        prisma.property.update({
          where: { id: propertyId },
          data: { status: PropertyStatus.ACTIVE },
        }),
    ],
    [
      'o proprietário está inativo',
      () =>
        prisma.user.update({
          where: { id: ownerId },
          data: { status: UserStatus.INACTIVE },
        }),
      () =>
        prisma.user.update({
          where: { id: ownerId },
          data: { status: UserStatus.ACTIVE },
        }),
    ],
  ])(
    'estorna pagamento tardio quando %s',
    async (_label, makeIneligible, restore) => {
      const booking = await reservation(ReservationStatus.EXPIRED);
      const paymentId = paidOrder(booking);
      await makeIneligible();

      try {
        await processEvent(PROCESSED, paymentId);
      } finally {
        await restore();
      }

      expect(await paymentRow(paymentId)).toMatchObject({
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.ROOM_UNAVAILABLE,
      });
      expect(mercadoPago.refunded).toContain(paymentId);
      expect(await reservationStatus(booking.id)).toBe(
        ReservationStatus.EXPIRED,
      );
      expect(await notificationsOf(booking.id)).toHaveLength(0);
    },
  );

  it('estorna pagamento tardio quando as datas foram ocupadas', async () => {
    const offset = (nextOffset += 5);
    const booking = await reservation(ReservationStatus.EXPIRED, offset);
    await reservation(ReservationStatus.CONFIRMED, offset + 1);
    const paymentId = paidOrder(booking);

    await processEvent(PROCESSED, paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.DATES_TAKEN,
    });
    expect(mercadoPago.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(ReservationStatus.EXPIRED);
  });

  it('estorna segunda order da mesma reserva já confirmada', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const firstPayment = paidOrder(booking);
    const secondPayment = mpOrder(newOrderId(), booking.id);

    await processEvent(PROCESSED, firstPayment);
    await processEvent(PROCESSED, secondPayment);

    expect((await paymentRow(firstPayment)).status).toBe(
      PaymentStatus.RECEIVED,
    );
    expect(await paymentRow(secondPayment)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.DUPLICATE_PAYMENT,
    });
    expect(mercadoPago.refunded).toContain(secondPayment);
    expect(mercadoPago.refunded).not.toContain(firstPayment);
    expect(await notificationsOf(booking.id)).toHaveLength(2);
  });

  it('estorna pagamento de reserva cancelada', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = paidOrder(booking);

    await processEvent(PROCESSED, paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.RESERVATION_CLOSED,
    });
    expect(mercadoPago.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CANCELLED,
    );
  });

  it('acha a reserva pelo external_reference quando a order não foi gravada', async () => {
    const booking = await prisma.reservation.update({
      where: { id: (await reservation(ReservationStatus.CANCELLED)).id },
      data: { paymentOrderId: null },
    });
    const paymentId = mpOrder(newOrderId(), booking.id);

    await processEvent(PROCESSED, paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.RESERVATION_CLOSED,
      reservationId: booking.id,
    });
    expect(mercadoPago.refunded).toContain(paymentId);
  });

  it('registra pagamento órfão sem estornar', async () => {
    const unknownReservation = mpOrder(newOrderId(), randomUUID());
    const invalidReference = mpOrder(newOrderId(), 'ext_ref_1234');
    const withoutReference = mpOrder(newOrderId(), null);

    const event = await processEvent(PROCESSED, unknownReservation);
    await processEvent(PROCESSED, invalidReference);
    await processEvent(PROCESSED, withoutReference);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect(await paymentRow(unknownReservation)).toMatchObject({
      status: PaymentStatus.ORPHAN,
      reservationId: null,
      amountCents: TOTAL_CENTS,
    });
    for (const id of [invalidReference, withoutReference]) {
      expect((await paymentRow(id)).status).toBe(PaymentStatus.ORPHAN);
    }
    for (const id of [unknownReservation, invalidReference, withoutReference]) {
      expect(mercadoPago.refunded).not.toContain(id);
    }
  });

  it.each([400, 404, 422])(
    'marca REFUND_FAILED quando o Mercado Pago recusa o estorno com %s e conclui o evento',
    async (status) => {
      const booking = await reservation(ReservationStatus.CANCELLED);
      const paymentId = paidOrder(booking);
      mercadoPago.refundError = new MercadoPagoRequestError(
        status,
        'Saldo insuficiente',
      );

      const event = await processEvent(PROCESSED, paymentId);

      expect(event.status).toBe(WebhookEventStatus.PROCESSED);
      expect((await paymentRow(paymentId)).status).toBe(
        PaymentStatus.REFUND_FAILED,
      );
    },
  );

  it('mantém REFUNDED quando a recusa do estorno chega depois de outra entrega estornar', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = paidOrder(booking);
    const spy = jest
      .spyOn(mercadoPago, 'refundOrder')
      .mockImplementationOnce(async () => {
        await prisma.payment.update({
          where: { externalPaymentId: paymentId },
          data: { status: PaymentStatus.REFUNDED },
        });
        throw new MercadoPagoRequestError(400, 'Cobrança já estornada');
      });

    try {
      const event = await processEvent(PROCESSED, paymentId);
      expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    } finally {
      spy.mockRestore();
    }

    expect((await paymentRow(paymentId)).status).toBe(PaymentStatus.REFUNDED);
  });

  it('marca REFUNDED e notifica o hóspede quando o estorno é concluído', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = paidOrder(booking);
    await processEvent(PROCESSED, paymentId);
    setOrderStatus(
      paymentId,
      MercadoPagoOrderStatus.REFUNDED,
      MercadoPagoOrderStatus.REFUNDED,
    );

    const event = await processEvent(REFUNDED, paymentId);
    await processEvent(REFUNDED, paymentId);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect((await paymentRow(paymentId)).status).toBe(PaymentStatus.REFUNDED);
    expect(await notificationsOf(booking.id)).toEqual([
      { userId: guestId, type: NotificationType.PAYMENT_REFUNDED },
    ]);
  });

  it('conclui evento de estorno de pagamento desconhecido sem efeito', async () => {
    const event = await processEvent(REFUNDED, newOrderId());

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
  });

  it('ignora eventos não tratados', async () => {
    const paymentId = mpOrder(newOrderId(), null);

    const event = await processEvent('order.action_required', paymentId);

    expect(event.status).toBe(WebhookEventStatus.IGNORED);
    expect(
      await prisma.payment.count({ where: { externalPaymentId: paymentId } }),
    ).toBe(0);
  });

  it('marca FAILED em erro, relança e aplica o efeito uma vez ao reprocessar', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking);
    const id = await deliver(PROCESSED, paymentId);
    mercadoPago.failGetOrder = true;

    await expect(processor.handleEvent(id)).rejects.toThrow();

    const failed = await prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { id },
    });
    expect(failed.status).toBe(WebhookEventStatus.FAILED);
    expect(failed.error).toContain('Mercado Pago indisponível');
    expect(failed.processedAt).toBeNull();

    mercadoPago.failGetOrder = false;
    await processor.handleEvent(id);
    await processor.handleEvent(id);

    const processed = await prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { id },
    });
    expect(processed.status).toBe(WebhookEventStatus.PROCESSED);
    expect(processed.processedAt).not.toBeNull();
    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CONFIRMED,
    );
    expect(await notificationsOf(booking.id)).toHaveLength(2);
  });

  it('aplica uma vez o mesmo evento processado em paralelo', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = paidOrder(booking);
    const first = await deliver(PROCESSED, paymentId);
    const second = first;

    await Promise.all([
      processor.handleEvent(first),
      processor.handleEvent(second),
    ]);

    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CONFIRMED,
    );
    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.RECEIVED,
      refundReason: null,
    });
    expect(mercadoPago.refunded).not.toContain(paymentId);
    expect(await notificationsOf(booking.id)).toHaveLength(2);
    expect(
      await prisma.processedWebhookEvent.count({
        where: {
          id: { in: [first, second] },
          status: WebhookEventStatus.PROCESSED,
        },
      }),
    ).toBe(1);
  });

  it('estorna pagamento tardio quando outra reserva ocupa as datas durante a confirmação', async () => {
    const offset = (nextOffset += 5);
    const booking = await reservation(ReservationStatus.EXPIRED, offset);
    const paymentId = paidOrder(booking);
    const id = await deliver(PROCESSED, paymentId);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let markInserted = () => {};
    const inserted = new Promise<void>((resolve) => (markInserted = resolve));
    const competitor = prisma.$transaction(
      async (tx) => {
        await reservation(ReservationStatus.AWAITING_PAYMENT, offset, tx);
        markInserted();
        await held;
      },
      { timeout: 20000 },
    );
    await inserted;

    const handling = processor.handleEvent(id);
    const deadline = Date.now() + 5000;
    const waitingLocks = async () => {
      const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database()`;
      return waiting;
    };
    while ((await waitingLocks()) === 0) {
      if (Date.now() > deadline) {
        throw new Error('A confirmação não aguardou a reserva concorrente.');
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    release();
    await competitor;
    await handling;

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.DATES_TAKEN,
    });
    expect(mercadoPago.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(ReservationStatus.EXPIRED);
    expect(
      (await prisma.processedWebhookEvent.findUniqueOrThrow({ where: { id } }))
        .status,
    ).toBe(WebhookEventStatus.PROCESSED);
  });

  it.each([
    ['action_required', 'waiting_transfer'],
    ['processing', 'in_process'],
    ['canceled', 'expired'],
    [MercadoPagoOrderStatus.REFUNDED, MercadoPagoOrderStatus.REFUNDED],
    [MercadoPagoOrderStatus.PROCESSED, 'partially_refunded'],
  ])(
    'ignora recebimento quando o Mercado Pago informa %s/%s',
    async (status, statusDetail) => {
      const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
      const paymentId = mpOrder(
        booking.paymentOrderId as string,
        booking.id,
        TOTAL_CENTS / 100,
        status,
        statusDetail,
      );

      const event = await processEvent(PROCESSED, paymentId);

      expect(event.status).toBe(WebhookEventStatus.IGNORED);
      expect(await reservationStatus(booking.id)).toBe(
        ReservationStatus.AWAITING_PAYMENT,
      );
      expect(
        await prisma.payment.count({ where: { externalPaymentId: paymentId } }),
      ).toBe(0);
      expect(mercadoPago.refunded).not.toContain(paymentId);
      expect(await notificationsOf(booking.id)).toHaveLength(0);
    },
  );

  it('retoma estorno pendente quando o Mercado Pago ainda informa a order como paga', async () => {
    const paymentId = await stuckRefund(
      MercadoPagoOrderStatus.PROCESSED,
      MercadoPagoOrderStatusDetail.ACCREDITED,
    );

    const event = await processEvent(PROCESSED, paymentId);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect(refundCalls(paymentId)).toBe(1);
    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_REQUESTED,
    );
  });

  it('não pede o estorno de novo quando o Mercado Pago já estornou a order', async () => {
    const paymentId = await stuckRefund(
      MercadoPagoOrderStatus.REFUNDED,
      MercadoPagoOrderStatus.REFUNDED,
    );

    await processEvent(PROCESSED, paymentId);

    expect(refundCalls(paymentId)).toBe(0);
    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_REQUESTED,
    );
  });

  it.each([
    ['erro de rede', () => new Error('socket hang up')],
    [
      'erro 5xx do Mercado Pago',
      () => new MercadoPagoRequestError(502, 'Bad gateway'),
    ],
    [
      'erro 429 do Mercado Pago',
      () => new MercadoPagoRequestError(429, 'Too many requests'),
    ],
    [
      'erro 401 do Mercado Pago',
      () => new MercadoPagoRequestError(401, 'Unauthorized'),
    ],
    [
      'erro 403 do Mercado Pago',
      () => new MercadoPagoRequestError(403, 'Forbidden'),
    ],
    [
      'erro 408 do Mercado Pago',
      () => new MercadoPagoRequestError(408, 'Request timeout'),
    ],
  ])(
    'mantém o estorno pendente e reprocessa após %s',
    async (_label, makeError) => {
      const booking = await reservation(ReservationStatus.CANCELLED);
      const paymentId = paidOrder(booking);
      const id = await deliver(PROCESSED, paymentId);
      mercadoPago.refundError = makeError();

      await expect(processor.handleEvent(id)).rejects.toThrow();

      const failed = await prisma.processedWebhookEvent.findUniqueOrThrow({
        where: { id },
      });
      expect(failed.status).toBe(WebhookEventStatus.FAILED);
      expect((await paymentRow(paymentId)).status).toBe(
        PaymentStatus.REFUND_REQUESTED,
      );
      expect(refundCalls(paymentId)).toBe(0);

      mercadoPago.refundError = null;
      await processor.handleEvent(id);
      await processor.handleEvent(id);

      const processed = await prisma.processedWebhookEvent.findUniqueOrThrow({
        where: { id },
      });
      expect(processed.status).toBe(WebhookEventStatus.PROCESSED);
      expect(refundCalls(paymentId)).toBe(1);
      expect(await paymentRow(paymentId)).toMatchObject({
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.RESERVATION_CLOSED,
      });
    },
  );

  it('ignora order.refunded quando o Mercado Pago não informa a order como estornada', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = paidOrder(booking);
    await processEvent(PROCESSED, paymentId);

    const event = await processEvent(REFUNDED, paymentId);

    expect(event.status).toBe(WebhookEventStatus.IGNORED);
    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_REQUESTED,
    );
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it.each([ReservationStatus.CHECKED_IN, ReservationStatus.CHECKED_OUT])(
    'estorna pagamento de reserva %s',
    async (status) => {
      const booking = await reservation(status);
      const paymentId = paidOrder(booking);

      await processEvent(PROCESSED, paymentId);

      expect(await paymentRow(paymentId)).toMatchObject({
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.RESERVATION_CLOSED,
      });
      expect(mercadoPago.refunded).toContain(paymentId);
      expect(await reservationStatus(booking.id)).toBe(status);
    },
  );
});
