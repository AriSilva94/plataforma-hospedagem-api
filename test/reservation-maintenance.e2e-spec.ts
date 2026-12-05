import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { App } from 'supertest/types';
import {
  toDbDate,
  todayInSaoPaulo,
} from '../src/availability/availability-rules';
import {
  NotificationType,
  ReservationStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { ReservationsService } from '../src/reservations/reservations.service';
import { TestAccounts, createE2eApp, publishProperty } from './support/e2e';
import { FakeMercadoPagoClient } from './support/fake-mercado-pago';

const MINUTE_IN_MS = 60 * 1000;
const addDays = (date: string, days: number): string => {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};
const BASE = addDays(todayInSaoPaulo(), 60);
const CHECK_IN = BASE;
const CHECK_OUT = addDays(BASE, 2);
const PAST_CHECK_IN = addDays(BASE, -10);
const PAST_CHECK_OUT = addDays(BASE, -8);
const OTHER_CHECK_IN = addDays(BASE, 10);
const OTHER_CHECK_OUT = addDays(BASE, 12);

describe('Manutenção de reservas (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mercadoPago: FakeMercadoPagoClient;
  let service: ReservationsService;
  let accounts: TestAccounts;
  let guestId: string;
  let guestProfileId: string;
  let roomId: string;
  const reservationIds: string[] = [];

  beforeAll(async () => {
    ({ app, prisma, mercadoPago } = await createE2eApp());
    service = app.get(ReservationsService);
    accounts = new TestAccounts(app, 'reservation-maintenance');
    const owner = await accounts.create(['OWNER'], 'Dona de teste');
    ({ roomId } = await publishProperty(app, owner.cookie));
    const guest = await accounts.create(['GUEST'], 'Hóspede de teste');
    guestId = guest.id;
    guestProfileId = (
      await prisma.guestProfile.findUniqueOrThrow({
        where: { userId: guest.id },
      })
    ).id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    mercadoPago.failCancelIds.clear();
    await prisma.reservation.deleteMany({
      where: { id: { in: reservationIds } },
    });
    reservationIds.length = 0;
  });

  afterAll(async () => {
    await accounts.removeAll();
    await app.close();
  });

  async function seed(
    status: ReservationStatus,
    overrides: {
      holdExpiresAt?: Date;
      checkIn?: string;
      checkOut?: string;
    } = {},
  ) {
    const row = await prisma.reservation.create({
      data: {
        roomId,
        guestProfileId,
        status,
        checkIn: toDbDate(overrides.checkIn ?? CHECK_IN),
        checkOut: toDbDate(overrides.checkOut ?? CHECK_OUT),
        guests: 1,
        nightlyPriceCents: 15000,
        totalCents: 30000,
        holdExpiresAt: overrides.holdExpiresAt ?? new Date(),
        paymentOrderId: `qr-${randomUUID()}`,
      },
    });
    reservationIds.push(row.id);
    return row;
  }

  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * MINUTE_IN_MS);

  const stored = (id: string) =>
    prisma.reservation.findUniqueOrThrow({ where: { id } });

  const notificationsOf = (reservationId: string) =>
    prisma.notification.findMany({
      where: { reservationId },
      select: { userId: true, type: true },
    });

  const at = (date: string) => new Date(`${date}T15:00:00Z`);

  it('expira a reserva após a tolerância, apaga o QR e notifica o hóspede', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });

    await service.runMaintenance();

    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.EXPIRED);
    expect(row.expiredAt).not.toBeNull();
    expect(mercadoPago.cancelled).toContain(booking.paymentOrderId);
    expect(await notificationsOf(booking.id)).toEqual([
      { userId: guestId, type: NotificationType.RESERVATION_EXPIRED },
    ]);
  });

  it('mantém a reserva dentro da tolerância', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(4),
    });

    await service.runMaintenance();

    expect((await stored(booking.id)).status).toBe(
      ReservationStatus.AWAITING_PAYMENT,
    );
    expect(mercadoPago.cancelled).not.toContain(booking.paymentOrderId);
  });

  it('expira mesmo quando apagar o QR falha', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });
    mercadoPago.failCancelIds.add(booking.paymentOrderId ?? '');

    await service.runMaintenance();

    expect((await stored(booking.id)).status).toBe(ReservationStatus.EXPIRED);
    expect(await notificationsOf(booking.id)).toHaveLength(1);
  });

  it('não expira nem notifica reserva já confirmada', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED, {
      holdExpiresAt: minutesAgo(60),
    });

    await service.runMaintenance();

    expect((await stored(booking.id)).status).toBe(ReservationStatus.CONFIRMED);
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('não notifica quando o pagamento confirma entre a leitura e a atualização', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });
    jest.spyOn(mercadoPago, 'cancelOrder').mockImplementationOnce(async () => {
      await prisma.reservation.update({
        where: { id: booking.id },
        data: { status: ReservationStatus.CONFIRMED },
      });
    });

    await service.runMaintenance();

    expect((await stored(booking.id)).status).toBe(ReservationStatus.CONFIRMED);
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('faz o check-in no dia da entrada', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED);

    await service.runMaintenance(at(CHECK_IN));

    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.CHECKED_IN);
    expect(row.checkedInAt).not.toBeNull();
  });

  it('faz o check-out no dia da saída', async () => {
    const booking = await seed(ReservationStatus.CHECKED_IN);

    await service.runMaintenance(at(CHECK_OUT));

    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.CHECKED_OUT);
    expect(row.checkedOutAt).not.toBeNull();
  });

  it('avança uma estadia perdida até o check-out em uma única execução', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED, {
      checkIn: PAST_CHECK_IN,
      checkOut: PAST_CHECK_OUT,
    });

    await service.runMaintenance(at(CHECK_IN));

    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.CHECKED_OUT);
    expect(row.checkedInAt).not.toBeNull();
    expect(row.checkedOutAt).not.toBeNull();
  });

  it('usa a data de São Paulo para o check-in', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED);

    await service.runMaintenance(new Date(`${CHECK_IN}T02:30:00Z`));
    expect((await stored(booking.id)).status).toBe(ReservationStatus.CONFIRMED);

    await service.runMaintenance(new Date(`${CHECK_IN}T03:30:00Z`));
    expect((await stored(booking.id)).status).toBe(
      ReservationStatus.CHECKED_IN,
    );
  });

  it('é idempotente ao rodar duas vezes seguidas', async () => {
    const expiring = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: new Date(at(CHECK_IN).getTime() - 6 * MINUTE_IN_MS),
    });
    await seed(ReservationStatus.CONFIRMED, {
      checkIn: PAST_CHECK_IN,
      checkOut: PAST_CHECK_OUT,
    });

    const snapshot = async () => ({
      rows: await prisma.reservation.findMany({
        where: { id: { in: reservationIds } },
        orderBy: { id: 'asc' },
      }),
      notifications: await prisma.notification.count({
        where: { userId: guestId },
      }),
    });

    await service.runMaintenance(at(CHECK_IN));
    const afterFirst = await snapshot();
    await service.runMaintenance(at(CHECK_IN));

    expect(await snapshot()).toEqual(afterFirst);
    expect(afterFirst.notifications).toBe(1);
    expect((await stored(expiring.id)).status).toBe(ReservationStatus.EXPIRED);
    expect(afterFirst.rows.map(({ status }) => status).sort()).toEqual(
      [ReservationStatus.CHECKED_OUT, ReservationStatus.EXPIRED].sort(),
    );
  });

  it('continua o lote quando uma reserva falha', async () => {
    const first = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });
    const second = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(7),
      checkIn: OTHER_CHECK_IN,
      checkOut: OTHER_CHECK_OUT,
    });
    jest
      .spyOn(prisma, '$transaction')
      .mockRejectedValueOnce(new Error('falha simulada'));

    await service.runMaintenance();

    const statuses = [
      (await stored(first.id)).status,
      (await stored(second.id)).status,
    ];
    expect(statuses).toContain(ReservationStatus.EXPIRED);
    expect(statuses).toContain(ReservationStatus.AWAITING_PAYMENT);
  });
});
