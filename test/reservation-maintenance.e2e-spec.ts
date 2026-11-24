import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { App } from 'supertest/types';
import { toDbDate } from '../src/availability/availability-rules';
import {
  NotificationType,
  ReservationStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { ReservationsService } from '../src/reservations/reservations.service';
import { TestAccounts, createE2eApp, publishProperty } from './support/e2e';
import { FakeAsaasClient } from './support/fake-asaas';

const MINUTE_IN_MS = 60 * 1000;
const CHECK_IN = '2026-12-10';
const CHECK_OUT = '2026-12-12';
const PAST_CHECK_IN = '2026-12-01';
const PAST_CHECK_OUT = '2026-12-03';

describe('Manutenção de reservas (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let asaas: FakeAsaasClient;
  let service: ReservationsService;
  let accounts: TestAccounts;
  let guestId: string;
  let guestProfileId: string;
  let roomId: string;
  const reservationIds: string[] = [];

  beforeAll(async () => {
    ({ app, prisma, asaas } = await createE2eApp());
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
    asaas.failDeleteIds.clear();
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
        pixQrCodeId: `qr-${randomUUID()}`,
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

    const result = await service.runMaintenance();

    expect(result.expired).toBe(1);
    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.EXPIRED);
    expect(row.expiredAt).not.toBeNull();
    expect(asaas.deleted).toContain(booking.pixQrCodeId);
    expect(await notificationsOf(booking.id)).toEqual([
      { userId: guestId, type: NotificationType.RESERVATION_EXPIRED },
    ]);
  });

  it('mantém a reserva dentro da tolerância', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(4),
    });

    const result = await service.runMaintenance();

    expect(result.expired).toBe(0);
    expect((await stored(booking.id)).status).toBe(
      ReservationStatus.AWAITING_PAYMENT,
    );
    expect(asaas.deleted).not.toContain(booking.pixQrCodeId);
  });

  it('expira mesmo quando apagar o QR falha', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });
    asaas.failDeleteIds.add(booking.pixQrCodeId ?? '');

    await service.runMaintenance();

    expect((await stored(booking.id)).status).toBe(ReservationStatus.EXPIRED);
    expect(await notificationsOf(booking.id)).toHaveLength(1);
  });

  it('não expira nem notifica reserva já confirmada', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED, {
      holdExpiresAt: minutesAgo(60),
      checkIn: '2027-06-10',
      checkOut: '2027-06-12',
    });

    const result = await service.runMaintenance();

    expect(result.expired).toBe(0);
    expect((await stored(booking.id)).status).toBe(ReservationStatus.CONFIRMED);
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('não notifica quando o pagamento confirma entre a leitura e a atualização', async () => {
    const booking = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });
    jest.spyOn(asaas, 'deleteStaticPixQr').mockImplementationOnce(async () => {
      await prisma.reservation.update({
        where: { id: booking.id },
        data: { status: ReservationStatus.CONFIRMED },
      });
    });

    const result = await service.runMaintenance();

    expect(result.expired).toBe(0);
    expect((await stored(booking.id)).status).toBe(ReservationStatus.CONFIRMED);
    expect(await notificationsOf(booking.id)).toHaveLength(0);
  });

  it('faz o check-in no dia da entrada', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED);

    const result = await service.runMaintenance(at(CHECK_IN));

    expect(result).toEqual({ expired: 0, checkedIn: 1, checkedOut: 0 });
    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.CHECKED_IN);
    expect(row.checkedInAt).not.toBeNull();
  });

  it('faz o check-out no dia da saída', async () => {
    const booking = await seed(ReservationStatus.CHECKED_IN);

    const result = await service.runMaintenance(at(CHECK_OUT));

    expect(result).toEqual({ expired: 0, checkedIn: 0, checkedOut: 1 });
    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.CHECKED_OUT);
    expect(row.checkedOutAt).not.toBeNull();
  });

  it('avança uma estadia perdida até o check-out em uma única execução', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED, {
      checkIn: PAST_CHECK_IN,
      checkOut: PAST_CHECK_OUT,
    });

    const result = await service.runMaintenance(at(CHECK_IN));

    expect(result).toEqual({ expired: 0, checkedIn: 1, checkedOut: 1 });
    const row = await stored(booking.id);
    expect(row.status).toBe(ReservationStatus.CHECKED_OUT);
    expect(row.checkedInAt).not.toBeNull();
    expect(row.checkedOutAt).not.toBeNull();
  });

  it('usa a data de São Paulo para o check-in', async () => {
    const booking = await seed(ReservationStatus.CONFIRMED);

    await service.runMaintenance(new Date('2026-12-10T02:30:00Z'));
    expect((await stored(booking.id)).status).toBe(ReservationStatus.CONFIRMED);

    await service.runMaintenance(new Date('2026-12-10T03:30:00Z'));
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

    const first = await service.runMaintenance(at(CHECK_IN));
    const second = await service.runMaintenance(at(CHECK_IN));

    expect(first).toEqual({ expired: 1, checkedIn: 1, checkedOut: 1 });
    expect(second).toEqual({ expired: 0, checkedIn: 0, checkedOut: 0 });
    expect(await notificationsOf(expiring.id)).toHaveLength(1);
  });

  it('continua o lote quando uma reserva falha', async () => {
    const first = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(6),
    });
    const second = await seed(ReservationStatus.AWAITING_PAYMENT, {
      holdExpiresAt: minutesAgo(7),
      checkIn: '2026-12-20',
      checkOut: '2026-12-22',
    });
    jest
      .spyOn(prisma, '$transaction')
      .mockRejectedValueOnce(new Error('falha simulada'));

    const result = await service.runMaintenance();

    expect(result.expired).toBe(1);
    const statuses = [
      (await stored(first.id)).status,
      (await stored(second.id)).status,
    ];
    expect(statuses).toContain(ReservationStatus.EXPIRED);
    expect(statuses).toContain(ReservationStatus.AWAITING_PAYMENT);
  });
});
