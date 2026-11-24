import { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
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
  AsaasPaymentStatus,
  AsaasRequestError,
} from '../src/payments/asaas.client';
import { PaymentProcessor } from '../src/payments/payment-processor.service';
import { RefundReason } from '../src/payments/payment-refund-reasons';
import { TestAccounts, createE2eApp, publishProperty } from './support/e2e';
import { FakeAsaasClient } from './support/fake-asaas';

const NIGHTLY_CENTS = 15000;
const NIGHTS = 2;
const TOTAL_CENTS = NIGHTLY_CENTS * NIGHTS;

const addDays = (date: string, days: number): string => {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};

describe('Webhook do Asaas (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let asaas: FakeAsaasClient;
  let processor: PaymentProcessor;
  let accounts: TestAccounts;
  let ownerId: string;
  let guestId: string;
  let guestProfileId: string;
  let roomId: string;
  let propertyId: string;
  let nextOffset = 30;
  const token = process.env.ASAAS_WEBHOOK_TOKEN ?? '';
  const eventIds: string[] = [];
  const paymentIds: string[] = [];

  beforeAll(async () => {
    ({ app, prisma, asaas } = await createE2eApp());
    processor = app.get(PaymentProcessor);
    accounts = new TestAccounts(app, 'asaas-webhook');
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
    asaas.failGetPayment = false;
    asaas.refundError = null;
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

  const newEventId = () => {
    const id = `evt_${randomUUID()}`;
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
        pixQrCodeId: `qr-${randomUUID()}`,
      },
    });
  }

  function asaasPayment(
    pixQrCodeId: string | null,
    value = TOTAL_CENTS / 100,
    status: string = AsaasPaymentStatus.RECEIVED,
  ) {
    const id = `pay_${randomUUID()}`;
    paymentIds.push(id);
    asaas.payments.set(id, { id, value, status, pixQrCodeId });
    return id;
  }

  function setAsaasStatus(id: string, status: string) {
    const payment = asaas.payments.get(id);
    if (payment) {
      asaas.payments.set(id, { ...payment, status });
    }
  }

  async function stuckRefund(asaasStatus: string) {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(
      booking.pixQrCodeId,
      TOTAL_CENTS / 100,
      asaasStatus,
    );
    await prisma.payment.create({
      data: {
        externalPaymentId: paymentId,
        reservationId: booking.id,
        pixQrCodeId: booking.pixQrCodeId,
        amountCents: TOTAL_CENTS,
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.RESERVATION_CLOSED,
      },
    });
    return paymentId;
  }

  const refundCalls = (id: string) =>
    asaas.refunded.filter((refunded) => refunded === id).length;

  const post = (body: unknown, header: string | null = token) => {
    const call = http().post('/webhooks/asaas');
    return header === null
      ? call.send(body as object)
      : call.set('asaas-access-token', header).send(body as object);
  };

  async function deliver(
    event: string,
    paymentId: string,
    eventId = newEventId(),
    value = TOTAL_CENTS / 100,
  ) {
    const response = await post({
      id: eventId,
      event,
      payment: { id: paymentId, value, billingType: 'PIX' },
    });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: true });
    const row = await prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { externalEventId: eventId },
    });
    return row.id;
  }

  async function processEvent(
    event: string,
    paymentId: string,
    value?: number,
  ) {
    const id = await deliver(event, paymentId, undefined, value);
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

  it('rejeita requisição sem token ou com token errado sem gravar nada', async () => {
    const missing = newEventId();
    const wrong = newEventId();
    const body = (id: string) => ({
      id,
      event: 'PAYMENT_RECEIVED',
      payment: { id: 'pay_x' },
    });

    await post(body(missing), null).expect(401);
    await post(body(wrong), `${token.slice(0, -1)}x`).expect(401);

    expect(
      await prisma.processedWebhookEvent.count({
        where: { externalEventId: { in: [missing, wrong] } },
      }),
    ).toBe(0);
  });

  it('rejeita corpo malformado com 400 sem gravar nada', async () => {
    const eventId = newEventId();

    await post({ id: eventId, event: 'PAYMENT_RECEIVED' }).expect(400);
    await post({ event: 'PAYMENT_RECEIVED', payment: { id: 'x' } }).expect(400);
    await post([]).expect(400);

    expect(
      await prisma.processedWebhookEvent.count({
        where: { externalEventId: eventId },
      }),
    ).toBe(0);
  });

  it('confirma a reserva e notifica hóspede e proprietário', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(booking.pixQrCodeId);

    const event = await processEvent('PAYMENT_RECEIVED', paymentId);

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

  it('ignora o valor do corpo e usa o valor consultado no Asaas', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(booking.pixQrCodeId);

    await processEvent('PAYMENT_RECEIVED', paymentId, 1);

    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CONFIRMED,
    );
    expect(asaas.refunded).not.toContain(paymentId);
  });

  it('processa evento duplicado uma única vez', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    const eventId = newEventId();

    const first = await deliver('PAYMENT_RECEIVED', paymentId, eventId);
    const second = await deliver('PAYMENT_RECEIVED', paymentId, eventId);
    await processor.handleEvent(first);
    await processor.handleEvent(second);
    await deliver('PAYMENT_RECEIVED', paymentId, eventId);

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
    expect(asaas.refunded).not.toContain(paymentId);
  });

  it('responde 5xx quando não consegue enfileirar e reenfileira na reentrega', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    const eventId = newEventId();
    const body = {
      id: eventId,
      event: 'PAYMENT_RECEIVED',
      payment: { id: paymentId, value: TOTAL_CENTS / 100, billingType: 'PIX' },
    };
    const failing = jest
      .spyOn(Queue.prototype, 'add')
      .mockRejectedValueOnce(new Error('Redis indisponível'));

    try {
      const failed = await post(body);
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
      await post(body).expect(200);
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
    const paymentId = asaasPayment(booking.pixQrCodeId, 10);

    await processEvent('PAYMENT_RECEIVED', paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.AMOUNT_MISMATCH,
      amountCents: 1000,
    });
    expect(asaas.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.AWAITING_PAYMENT,
    );
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('confirma pagamento tardio de reserva expirada com datas livres', async () => {
    const booking = await reservation(ReservationStatus.EXPIRED);
    const paymentId = asaasPayment(booking.pixQrCodeId);

    await processEvent('PAYMENT_RECEIVED', paymentId);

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
      const paymentId = asaasPayment(booking.pixQrCodeId);
      await prisma.room.update({
        where: { id: roomId },
        data: { status: roomStatus },
      });

      try {
        await processEvent('PAYMENT_RECEIVED', paymentId);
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
      expect(asaas.refunded).toContain(paymentId);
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
      const paymentId = asaasPayment(booking.pixQrCodeId);
      await makeIneligible();

      try {
        await processEvent('PAYMENT_RECEIVED', paymentId);
      } finally {
        await restore();
      }

      expect(await paymentRow(paymentId)).toMatchObject({
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.ROOM_UNAVAILABLE,
      });
      expect(asaas.refunded).toContain(paymentId);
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
    const paymentId = asaasPayment(booking.pixQrCodeId);

    await processEvent('PAYMENT_RECEIVED', paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.DATES_TAKEN,
    });
    expect(asaas.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(ReservationStatus.EXPIRED);
  });

  it('estorna segundo pagamento de reserva já confirmada', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const firstPayment = asaasPayment(booking.pixQrCodeId);
    const secondPayment = asaasPayment(booking.pixQrCodeId);

    await processEvent('PAYMENT_RECEIVED', firstPayment);
    await processEvent('PAYMENT_RECEIVED', secondPayment);

    expect((await paymentRow(firstPayment)).status).toBe(
      PaymentStatus.RECEIVED,
    );
    expect(await paymentRow(secondPayment)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.DUPLICATE_PAYMENT,
    });
    expect(asaas.refunded).toContain(secondPayment);
    expect(asaas.refunded).not.toContain(firstPayment);
    expect(await notificationsOf(booking.id)).toHaveLength(2);
  });

  it('estorna pagamento de reserva cancelada', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(booking.pixQrCodeId);

    await processEvent('PAYMENT_RECEIVED', paymentId);

    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.REFUND_REQUESTED,
      refundReason: RefundReason.RESERVATION_CLOSED,
    });
    expect(asaas.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.CANCELLED,
    );
  });

  it('registra pagamento órfão sem estornar', async () => {
    const paymentId = asaasPayment(`qr-${randomUUID()}`);
    const withoutQr = asaasPayment(null);

    const event = await processEvent('PAYMENT_RECEIVED', paymentId);
    await processEvent('PAYMENT_RECEIVED', withoutQr);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect(await paymentRow(paymentId)).toMatchObject({
      status: PaymentStatus.ORPHAN,
      reservationId: null,
      amountCents: TOTAL_CENTS,
    });
    expect((await paymentRow(withoutQr)).status).toBe(PaymentStatus.ORPHAN);
    expect(asaas.refunded).not.toContain(paymentId);
    expect(asaas.refunded).not.toContain(withoutQr);
  });

  it.each([400, 404, 422])(
    'marca REFUND_FAILED quando o Asaas recusa o estorno com %s e conclui o evento',
    async (status) => {
      const booking = await reservation(ReservationStatus.CANCELLED);
      const paymentId = asaasPayment(booking.pixQrCodeId);
      asaas.refundError = new AsaasRequestError(status, 'Saldo insuficiente');

      const event = await processEvent('PAYMENT_RECEIVED', paymentId);

      expect(event.status).toBe(WebhookEventStatus.PROCESSED);
      expect((await paymentRow(paymentId)).status).toBe(
        PaymentStatus.REFUND_FAILED,
      );
    },
  );

  it('mantém REFUNDED quando a recusa do estorno chega depois de outra entrega estornar', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    const spy = jest
      .spyOn(asaas, 'refundPayment')
      .mockImplementationOnce(async () => {
        await prisma.payment.update({
          where: { externalPaymentId: paymentId },
          data: { status: PaymentStatus.REFUNDED },
        });
        throw new AsaasRequestError(400, 'Cobrança já estornada');
      });

    try {
      const event = await processEvent('PAYMENT_RECEIVED', paymentId);
      expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    } finally {
      spy.mockRestore();
    }

    expect((await paymentRow(paymentId)).status).toBe(PaymentStatus.REFUNDED);
  });

  it('marca REFUNDED e notifica o hóspede quando o estorno é concluído', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    await processEvent('PAYMENT_RECEIVED', paymentId);
    setAsaasStatus(paymentId, AsaasPaymentStatus.REFUNDED);

    const event = await processEvent('PAYMENT_REFUNDED', paymentId);
    await processEvent('PAYMENT_REFUNDED', paymentId);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect((await paymentRow(paymentId)).status).toBe(PaymentStatus.REFUNDED);
    expect(await notificationsOf(booking.id)).toEqual([
      { userId: guestId, type: NotificationType.PAYMENT_REFUNDED },
    ]);
  });

  it('marca REFUND_FAILED quando o estorno é negado', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    await processEvent('PAYMENT_RECEIVED', paymentId);

    await processEvent('PAYMENT_REFUND_DENIED', paymentId);

    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_FAILED,
    );
  });

  it('conclui evento de estorno de pagamento desconhecido sem efeito', async () => {
    const event = await processEvent('PAYMENT_REFUNDED', `pay_${randomUUID()}`);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
  });

  it('ignora eventos não tratados', async () => {
    const paymentId = asaasPayment(null);

    const event = await processEvent('PAYMENT_CREATED', paymentId);

    expect(event.status).toBe(WebhookEventStatus.IGNORED);
    expect(
      await prisma.payment.count({ where: { externalPaymentId: paymentId } }),
    ).toBe(0);
  });

  it('marca FAILED em erro, relança e aplica o efeito uma vez ao reprocessar', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    const id = await deliver('PAYMENT_RECEIVED', paymentId);
    asaas.failGetPayment = true;

    await expect(processor.handleEvent(id)).rejects.toThrow();

    const failed = await prisma.processedWebhookEvent.findUniqueOrThrow({
      where: { id },
    });
    expect(failed.status).toBe(WebhookEventStatus.FAILED);
    expect(failed.error).toContain('Asaas indisponível');
    expect(failed.processedAt).toBeNull();

    asaas.failGetPayment = false;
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

  it('trata entregas simultâneas do mesmo pagamento como duplicadas', async () => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    const first = await deliver('PAYMENT_RECEIVED', paymentId);
    const second = await deliver('PAYMENT_RECEIVED', paymentId);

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
    expect(asaas.refunded).not.toContain(paymentId);
    expect(await notificationsOf(booking.id)).toHaveLength(2);
    expect(
      await prisma.processedWebhookEvent.count({
        where: {
          id: { in: [first, second] },
          status: WebhookEventStatus.PROCESSED,
        },
      }),
    ).toBe(2);
  });

  it('estorna pagamento tardio quando outra reserva ocupa as datas durante a confirmação', async () => {
    const offset = (nextOffset += 5);
    const booking = await reservation(ReservationStatus.EXPIRED, offset);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    const id = await deliver('PAYMENT_RECEIVED', paymentId);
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
    expect(asaas.refunded).toContain(paymentId);
    expect(await reservationStatus(booking.id)).toBe(ReservationStatus.EXPIRED);
    expect(
      (await prisma.processedWebhookEvent.findUniqueOrThrow({ where: { id } }))
        .status,
    ).toBe(WebhookEventStatus.PROCESSED);
  });

  it.each([
    AsaasPaymentStatus.PENDING,
    AsaasPaymentStatus.REFUNDED,
    AsaasPaymentStatus.REFUND_IN_PROGRESS,
  ])('ignora recebimento quando o Asaas informa status %s', async (status) => {
    const booking = await reservation(ReservationStatus.AWAITING_PAYMENT);
    const paymentId = asaasPayment(
      booking.pixQrCodeId,
      TOTAL_CENTS / 100,
      status,
    );

    const event = await processEvent('PAYMENT_RECEIVED', paymentId);

    expect(event.status).toBe(WebhookEventStatus.IGNORED);
    expect(await reservationStatus(booking.id)).toBe(
      ReservationStatus.AWAITING_PAYMENT,
    );
    expect(
      await prisma.payment.count({ where: { externalPaymentId: paymentId } }),
    ).toBe(0);
    expect(asaas.refunded).not.toContain(paymentId);
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('retoma estorno pendente quando o Asaas ainda informa o pagamento como recebido', async () => {
    const paymentId = await stuckRefund(AsaasPaymentStatus.RECEIVED);

    const event = await processEvent('PAYMENT_RECEIVED', paymentId);

    expect(event.status).toBe(WebhookEventStatus.PROCESSED);
    expect(refundCalls(paymentId)).toBe(1);
    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_REQUESTED,
    );
  });

  it('não pede o estorno de novo quando o Asaas já registrou o pedido', async () => {
    const paymentId = await stuckRefund(AsaasPaymentStatus.REFUND_REQUESTED);

    await processEvent('PAYMENT_RECEIVED', paymentId);

    expect(refundCalls(paymentId)).toBe(0);
    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_REQUESTED,
    );
  });

  it.each([
    ['erro de rede', () => new Error('socket hang up')],
    ['erro 5xx do Asaas', () => new AsaasRequestError(502, 'Bad gateway')],
    [
      'erro 429 do Asaas',
      () => new AsaasRequestError(429, 'Too many requests'),
    ],
    ['erro 401 do Asaas', () => new AsaasRequestError(401, 'Unauthorized')],
    ['erro 403 do Asaas', () => new AsaasRequestError(403, 'Forbidden')],
    ['erro 408 do Asaas', () => new AsaasRequestError(408, 'Request timeout')],
  ])(
    'mantém o estorno pendente e reprocessa após %s',
    async (_label, makeError) => {
      const booking = await reservation(ReservationStatus.CANCELLED);
      const paymentId = asaasPayment(booking.pixQrCodeId);
      const id = await deliver('PAYMENT_RECEIVED', paymentId);
      asaas.refundError = makeError();

      await expect(processor.handleEvent(id)).rejects.toThrow();

      const failed = await prisma.processedWebhookEvent.findUniqueOrThrow({
        where: { id },
      });
      expect(failed.status).toBe(WebhookEventStatus.FAILED);
      expect((await paymentRow(paymentId)).status).toBe(
        PaymentStatus.REFUND_REQUESTED,
      );
      expect(refundCalls(paymentId)).toBe(0);

      asaas.refundError = null;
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

  it('ignora PAYMENT_REFUNDED quando o Asaas não informa o pagamento como estornado', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    await processEvent('PAYMENT_RECEIVED', paymentId);

    const event = await processEvent('PAYMENT_REFUNDED', paymentId);

    expect(event.status).toBe(WebhookEventStatus.IGNORED);
    expect((await paymentRow(paymentId)).status).toBe(
      PaymentStatus.REFUND_REQUESTED,
    );
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('mantém REFUNDED quando a negativa de estorno chega atrasada', async () => {
    const booking = await reservation(ReservationStatus.CANCELLED);
    const paymentId = asaasPayment(booking.pixQrCodeId);
    await processEvent('PAYMENT_RECEIVED', paymentId);
    setAsaasStatus(paymentId, AsaasPaymentStatus.REFUNDED);
    await processEvent('PAYMENT_REFUNDED', paymentId);

    await processEvent('PAYMENT_REFUND_DENIED', paymentId);

    expect((await paymentRow(paymentId)).status).toBe(PaymentStatus.REFUNDED);
  });

  it.each([ReservationStatus.CHECKED_IN, ReservationStatus.CHECKED_OUT])(
    'estorna pagamento de reserva %s',
    async (status) => {
      const booking = await reservation(status);
      const paymentId = asaasPayment(booking.pixQrCodeId);

      await processEvent('PAYMENT_RECEIVED', paymentId);

      expect(await paymentRow(paymentId)).toMatchObject({
        status: PaymentStatus.REFUND_REQUESTED,
        refundReason: RefundReason.RESERVATION_CLOSED,
      });
      expect(asaas.refunded).toContain(paymentId);
      expect(await reservationStatus(booking.id)).toBe(status);
    },
  );
});
