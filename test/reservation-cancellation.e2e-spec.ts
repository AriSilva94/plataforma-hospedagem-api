import { INestApplication, Logger } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  toDbDate,
  todayInSaoPaulo,
} from '../src/availability/availability-rules';
import {
  GenderIdentity,
  NotificationType,
  Prisma,
  ReservationActor,
  ReservationStatus,
  RoomStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { ReservationsService } from '../src/reservations/reservations.service';
import {
  TestAccounts,
  createE2eApp,
  png,
  publishProperty,
  roomInput,
} from './support/e2e';
import { FakeMercadoPagoClient } from './support/fake-mercado-pago';

const addDays = (date: string, days: number): string => {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};

type Account = { id: string; email: string; cookie: string };
type Body = Record<string, unknown>;

describe('Cancelamento e ocupação de reservas (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mercadoPago: FakeMercadoPagoClient;
  let accounts: TestAccounts;
  let owner: Account;
  let propertyId: string;
  let roomId: string;
  const today = todayInSaoPaulo();
  const day = (offset: number) => addDays(today, offset);

  beforeAll(async () => {
    ({ app, prisma, mercadoPago } = await createE2eApp());
    accounts = new TestAccounts(app, 'reservation-cancellation');
    owner = await accounts.create(['OWNER'], 'Dona de teste');
    ({ propertyId, roomId } = await publishProperty(app, owner.cookie, {
      property: { city: 'Pradópolis', state: 'SP' },
    }));
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await accounts.removeAll();
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  async function guest(): Promise<Account> {
    const account = await accounts.create(['GUEST'], 'Hóspede de teste');
    await prisma.guestProfile.update({
      where: { userId: account.id },
      data: { genderIdentity: GenderIdentity.WOMAN },
    });
    return account;
  }

  async function seed(
    account: Account,
    status: ReservationStatus,
    from: number,
    to: number,
    targetRoomId = roomId,
  ) {
    const { id: guestProfileId } = await prisma.guestProfile.findUniqueOrThrow({
      where: { userId: account.id },
    });
    return prisma.reservation.create({
      data: {
        roomId: targetRoomId,
        guestProfileId,
        status,
        checkIn: toDbDate(day(from)),
        checkOut: toDbDate(day(to)),
        guests: 1,
        nightlyPriceCents: 15000,
        totalCents: 15000 * (to - from),
        holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
  }

  const reserve = (
    account: Account,
    from: number,
    to: number,
    targetRoomId = roomId,
  ) =>
    http()
      .post('/reservations')
      .set('Cookie', account.cookie)
      .send({
        roomId: targetRoomId,
        checkIn: day(from),
        checkOut: day(to),
        guests: 1,
      });

  const guestCancel = (account: Account, id: string, body: Body = {}) =>
    http()
      .post(`/reservations/${id}/cancel`)
      .set('Cookie', account.cookie)
      .send(body);

  const ownerCancel = (cookie: string, id: string, body: Body) =>
    http()
      .post(`/owner/reservations/${id}/cancel`)
      .set('Cookie', cookie)
      .send(body);

  const notificationsOf = (reservationId: string) =>
    prisma.notification.findMany({ where: { reservationId } });

  describe('cancelamento pelo hóspede', () => {
    it('cancela reserva aguardando pagamento, apaga o QR, não notifica e libera as datas', async () => {
      const account = await guest();
      const created = await reserve(account, 110, 112).expect(201);
      const { id } = created.body as { id: string };
      const { paymentOrderId } = await prisma.reservation.findUniqueOrThrow({
        where: { id },
      });

      const response = await guestCancel(account, id, {
        reason: 'Mudei de ideia',
      }).expect(200);

      expect(response.body).toMatchObject({
        id,
        status: ReservationStatus.CANCELLED,
        cancelledBy: ReservationActor.GUEST,
        cancelReason: 'Mudei de ideia',
        pix: null,
      });
      expect(mercadoPago.cancelled).toContain(paymentOrderId);
      expect(await notificationsOf(id)).toEqual([]);
      await reserve(await guest(), 110, 112).expect(201);
    });

    it('cancela reserva confirmada, notifica o proprietário e libera as datas', async () => {
      const account = await guest();
      const { id } = await seed(account, ReservationStatus.CONFIRMED, 120, 122);

      const response = await guestCancel(account, id).expect(200);

      expect(response.body).toMatchObject({
        status: ReservationStatus.CANCELLED,
        cancelledBy: ReservationActor.GUEST,
        cancelReason: null,
      });
      const notifications = await notificationsOf(id);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        userId: owner.id,
        type: NotificationType.RESERVATION_CANCELLED,
      });
      await reserve(await guest(), 120, 122).expect(201);
    });

    it('grava motivo só com espaços como nulo', async () => {
      const account = await guest();
      const { id } = await seed(account, ReservationStatus.CONFIRMED, 340, 342);

      await guestCancel(account, id, { reason: '   ' }).expect(200);

      expect(
        (await prisma.reservation.findUniqueOrThrow({ where: { id } }))
          .cancelReason,
      ).toBeNull();
    });

    it('cancela mesmo quando apagar o QR no Asaas falha, registrando o erro', async () => {
      const account = await guest();
      const created = await reserve(account, 350, 352).expect(201);
      const { id } = created.body as { id: string };
      const { paymentOrderId } = await prisma.reservation.findUniqueOrThrow({
        where: { id },
      });
      mercadoPago.failCancelIds.add(paymentOrderId as string);
      const logged = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {});

      const response = await guestCancel(account, id).expect(200);

      expect(response.body).toMatchObject({
        status: ReservationStatus.CANCELLED,
      });
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining(`Falha ao cancelar o PIX da reserva ${id}`),
      );
      mercadoPago.failCancelIds.clear();
      jest.restoreAllMocks();
    });

    it('recusa estados finais e terceiros', async () => {
      const account = await guest();
      for (const [index, status] of [
        ReservationStatus.CHECKED_IN,
        ReservationStatus.CHECKED_OUT,
        ReservationStatus.EXPIRED,
        ReservationStatus.CANCELLED,
      ].entries()) {
        const { id } = await seed(
          account,
          status,
          130 + index * 3,
          132 + index * 3,
        );
        await guestCancel(account, id).expect(409);
        expect(
          (await prisma.reservation.findUniqueOrThrow({ where: { id } }))
            .status,
        ).toBe(status);
      }
      const { id } = await seed(account, ReservationStatus.CONFIRMED, 150, 152);
      await guestCancel(await guest(), id).expect(404);
      await guestCancel(owner, id).expect(404);
      await http().post(`/reservations/${id}/cancel`).expect(401);
      await guestCancel(account, id, { reason: 'x'.repeat(501) }).expect(400);
    });

    it('responde 409 quando a manutenção já avançou a reserva', async () => {
      const account = await guest();
      const { id } = await seed(account, ReservationStatus.CONFIRMED, 0, 1);
      await app.get(ReservationsService).runMaintenance();

      await guestCancel(account, id).expect(409);
      expect(
        (await prisma.reservation.findUniqueOrThrow({ where: { id } })).status,
      ).toBe(ReservationStatus.CHECKED_IN);
    });

    it('não sobrescreve quando o estado muda entre a leitura e a atualização', async () => {
      const account = await guest();
      const { id } = await seed(account, ReservationStatus.CHECKED_IN, -3, -1);
      jest.spyOn(prisma.reservation, 'findFirst').mockResolvedValueOnce({
        status: ReservationStatus.CONFIRMED,
        paymentOrderId: null,
        room: { property: { ownerProfile: { userId: owner.id } } },
        guestProfile: { userId: account.id },
      } as never);

      await guestCancel(account, id).expect(409);
      jest.restoreAllMocks();
      expect(
        (await prisma.reservation.findUniqueOrThrow({ where: { id } })).status,
      ).toBe(ReservationStatus.CHECKED_IN);
      expect(await notificationsOf(id)).toEqual([]);
    });
  });

  describe('cancelamento pelo proprietário', () => {
    it('cancela reserva confirmada com motivo, notifica o hóspede e libera as datas', async () => {
      const account = await guest();
      const { id } = await seed(account, ReservationStatus.CONFIRMED, 160, 162);

      const response = await ownerCancel(owner.cookie, id, {
        reason: 'Manutenção no quarto',
      }).expect(200);

      expect(response.body).toMatchObject({
        status: ReservationStatus.CANCELLED,
        cancelledBy: ReservationActor.OWNER,
        cancelReason: 'Manutenção no quarto',
      });
      const notifications = await notificationsOf(id);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        userId: account.id,
        type: NotificationType.RESERVATION_CANCELLED,
      });
      await reserve(await guest(), 160, 162).expect(201);
    });

    it('exige motivo de 3 a 500 caracteres', async () => {
      const account = await guest();
      const { id } = await seed(account, ReservationStatus.CONFIRMED, 170, 172);

      await ownerCancel(owner.cookie, id, {}).expect(400);
      await ownerCancel(owner.cookie, id, { reason: 'ab' }).expect(400);
      await ownerCancel(owner.cookie, id, { reason: '  a ' }).expect(400);
      await ownerCancel(owner.cookie, id, { reason: 'x'.repeat(501) }).expect(
        400,
      );
      expect(
        (await prisma.reservation.findUniqueOrThrow({ where: { id } })).status,
      ).toBe(ReservationStatus.CONFIRMED);
    });

    it('recusa reserva aguardando pagamento, outros estados e outro proprietário', async () => {
      const account = await guest();
      const awaiting = await seed(
        account,
        ReservationStatus.AWAITING_PAYMENT,
        180,
        182,
      );
      const checkedIn = await seed(
        account,
        ReservationStatus.CHECKED_IN,
        183,
        185,
      );
      const confirmed = await seed(
        account,
        ReservationStatus.CONFIRMED,
        186,
        188,
      );
      const stranger = await accounts.create(['OWNER'], 'Outro dono');

      await ownerCancel(owner.cookie, awaiting.id, { reason: 'Motivo' }).expect(
        409,
      );
      await ownerCancel(owner.cookie, checkedIn.id, {
        reason: 'Motivo',
      }).expect(409);
      await ownerCancel(stranger.cookie, confirmed.id, {
        reason: 'Motivo',
      }).expect(404);
      await ownerCancel(account.cookie, confirmed.id, {
        reason: 'Motivo',
      }).expect(404);
      await http()
        .post(`/owner/reservations/${confirmed.id}/cancel`)
        .send({ reason: 'Motivo' })
        .expect(401);
    });
  });

  describe('lista do proprietário', () => {
    it('lista só as reservas dos próprios quartos, sem dados de contato nem PIX', async () => {
      const otherOwner = await accounts.create(['OWNER'], 'Outro dono');
      const { roomId: otherRoomId } = await publishProperty(
        app,
        otherOwner.cookie,
      );
      const { roomId: ownRoomId } = await publishProperty(app, owner.cookie);
      const account = await guest();
      const first = await seed(
        account,
        ReservationStatus.CONFIRMED,
        200,
        202,
        ownRoomId,
      );
      const second = await seed(
        account,
        ReservationStatus.CANCELLED,
        210,
        212,
        ownRoomId,
      );
      const foreign = await seed(
        account,
        ReservationStatus.CONFIRMED,
        200,
        202,
        otherRoomId,
      );
      const ownIds = [first.id, second.id];

      const response = await http()
        .get('/owner/reservations')
        .set('Cookie', owner.cookie)
        .expect(200);

      const items = (response.body as { items: Body[] }).items;
      const ids = items.map(({ id }) => id);
      expect(ids).toEqual(expect.arrayContaining(ownIds));
      expect(ids).not.toContain(foreign.id);
      const own = items.filter(({ id }) => ownIds.includes(id as string));
      expect(own.map(({ id }) => id)).toEqual([second.id, first.id]);
      for (const item of items) {
        expect(item).not.toHaveProperty('pix');
        expect(item).toMatchObject({ guest: { name: 'Hóspede de teste' } });
        expect(Object.keys(item.guest as Body)).toEqual(['name']);
      }
      expect(JSON.stringify(response.body)).not.toContain(account.email);
      expect(JSON.stringify(response.body)).not.toContain('+5511912345678');

      const filtered = await http()
        .get('/owner/reservations?status=CANCELLED')
        .set('Cookie', owner.cookie)
        .expect(200);
      const filteredItems = (filtered.body as { items: Body[] }).items;
      expect(filteredItems.map(({ id }) => id)).toContain(second.id);
      expect(filteredItems.map(({ id }) => id)).not.toContain(first.id);
      expect(
        filteredItems.every(
          ({ status }) => status === ReservationStatus.CANCELLED,
        ),
      ).toBe(true);

      await http()
        .get('/owner/reservations?status=NOPE')
        .set('Cookie', owner.cookie)
        .expect(400);
      await http().get('/owner/reservations').expect(401);
    });
  });

  describe('ocupação pública', () => {
    it('exclui do filtro de entrada o quarto ocupado na noite, mas não no dia de saída', async () => {
      const account = await guest();
      const { roomId: busyRoom } = await publishProperty(app, owner.cookie, {
        property: { city: 'Pradópolis', state: 'SP' },
      });
      await seed(
        account,
        ReservationStatus.AWAITING_PAYMENT,
        220,
        222,
        busyRoom,
      );
      const ids = async (path: string, checkIn: string) => {
        const response = await http()
          .get(`${path}?city=Pradópolis&state=SP&limit=48&checkIn=${checkIn}`)
          .expect(200);
        return (response.body as { items: { id: string }[] }).items.map(
          ({ id }) => id,
        );
      };

      expect(await ids('/rooms', day(220))).not.toContain(busyRoom);
      expect(await ids('/rooms', day(221))).not.toContain(busyRoom);
      expect(await ids('/rooms', day(222))).toContain(busyRoom);
      expect(await ids('/rooms', day(219))).toContain(busyRoom);
      expect(await ids('/rooms/featured', day(220))).not.toContain(busyRoom);
    });

    it('calcula o status do quarto na página do imóvel', async () => {
      const account = await guest();
      const { propertyId: page, roomId: pageRoom } = await publishProperty(
        app,
        owner.cookie,
      );
      await seed(account, ReservationStatus.CONFIRMED, 230, 233, pageRoom);
      await seed(
        account,
        ReservationStatus.AWAITING_PAYMENT,
        240,
        242,
        pageRoom,
      );
      await prisma.roomBlockedDate.create({
        data: { roomId: pageRoom, date: toDbDate(day(251)) },
      });
      await seed(account, ReservationStatus.CONFIRMED, 250, 252, pageRoom);
      const statusFor = async (query: string) => {
        const response = await http()
          .get(`/properties/${page}?${query}`)
          .expect(200);
        const rooms = (
          response.body as { rooms: { availabilityStatus: string }[] }
        ).rooms;
        return rooms[0].availabilityStatus;
      };

      expect(await statusFor(`checkIn=${day(231)}&checkOut=${day(234)}`)).toBe(
        'RESERVED',
      );
      expect(await statusFor(`checkIn=${day(241)}&checkOut=${day(243)}`)).toBe(
        'IN_RESERVATION',
      );
      expect(await statusFor(`checkIn=${day(232)}&checkOut=${day(242)}`)).toBe(
        'RESERVED',
      );
      expect(await statusFor(`checkIn=${day(250)}&checkOut=${day(253)}`)).toBe(
        'BLOCKED',
      );
      expect(await statusFor(`checkIn=${day(233)}`)).toBe('AVAILABLE');
      expect(await statusFor(`checkIn=${day(232)}`)).toBe('RESERVED');
      expect(await statusFor(`checkIn=${day(243)}&checkOut=${day(245)}`)).toBe(
        'AVAILABLE',
      );
      expect(await statusFor('')).toBe('AVAILABLE');
    });
  });

  describe('quarto com histórico', () => {
    async function extraRoom() {
      const response = await http()
        .post(`/owner/properties/${propertyId}/rooms`)
        .set('Cookie', owner.cookie)
        .send(roomInput)
        .expect(201);
      return (response.body as { id: string }).id;
    }

    const removeRoom = (id: string) =>
      http().delete(`/owner/rooms/${id}`).set('Cookie', owner.cookie);

    const patchStatus = (id: string, status: RoomStatus) =>
      http()
        .patch(`/owner/rooms/${id}`)
        .set('Cookie', owner.cookie)
        .send({ status });

    it('exclui de verdade o quarto sem reservas', async () => {
      const id = await extraRoom();

      const response = await removeRoom(id).expect(204);

      expect(response.body).toEqual({});
      expect(await prisma.room.findUnique({ where: { id } })).toBeNull();
    });

    it('arquiva o quarto que só tem histórico, mantendo as mídias', async () => {
      const id = await extraRoom();
      await http()
        .post(`/owner/rooms/${id}/media`)
        .set('Cookie', owner.cookie)
        .attach('file', png, 'quarto.png')
        .expect(201);
      const account = await guest();
      await seed(account, ReservationStatus.EXPIRED, 260, 262, id);
      await seed(account, ReservationStatus.CANCELLED, 262, 264, id);
      await seed(account, ReservationStatus.CHECKED_OUT, -4, -2, id);

      const response = await removeRoom(id).expect(200);

      expect(response.body).toEqual({ archived: true });
      const room = await prisma.room.findUniqueOrThrow({
        where: { id },
        include: { media: true },
      });
      expect(room.status).toBe(RoomStatus.INACTIVE);
      expect(room.media).toHaveLength(1);
    });

    it('recusa excluir e pausar quando há reserva que segura datas', async () => {
      const id = await extraRoom();
      const account = await guest();
      await seed(account, ReservationStatus.CONFIRMED, 270, 272, id);

      await removeRoom(id).expect(409);
      await patchStatus(id, RoomStatus.UNAVAILABLE).expect(409);
      await patchStatus(id, RoomStatus.INACTIVE).expect(409);
      await http()
        .patch(`/owner/rooms/${id}`)
        .set('Cookie', owner.cookie)
        .send({ title: 'Novo título' })
        .expect(200);
      expect(
        (await prisma.room.findUniqueOrThrow({ where: { id } })).status,
      ).toBe(RoomStatus.AVAILABLE);
    });

    it('permite pausar o quarto sem reserva que segure datas', async () => {
      const id = await extraRoom();
      const account = await guest();
      await seed(account, ReservationStatus.CANCELLED, 280, 282, id);

      await patchStatus(id, RoomStatus.UNAVAILABLE).expect(200);
      await patchStatus(id, RoomStatus.AVAILABLE).expect(200);
    });

    it('mantém a regra de imóvel publicado ao arquivar o último quarto', async () => {
      const single = await publishProperty(app, owner.cookie);
      const account = await guest();
      await seed(account, ReservationStatus.EXPIRED, 290, 292, single.roomId);

      await removeRoom(single.roomId).expect(422);
      expect(
        (await prisma.room.findUniqueOrThrow({ where: { id: single.roomId } }))
          .status,
      ).toBe(RoomStatus.AVAILABLE);
    });

    async function untilBackendWaitsOnLock() {
      const deadline = Date.now() + 5000;
      for (;;) {
        const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()`;
        if (waiting > 0) {
          return;
        }
        if (Date.now() > deadline) {
          throw new Error('Nenhuma requisição aguardou o lock do quarto.');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    async function holdingRoomLock(
      targetRoomId: string,
      work: (tx: Prisma.TransactionClient) => Promise<void>,
    ) {
      let release = () => {};
      const proceed = new Promise<void>((resolve) => (release = resolve));
      let markLocked = () => {};
      const locked = new Promise<void>((resolve) => (markLocked = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM rooms WHERE id = ${targetRoomId}::uuid FOR UPDATE`;
          markLocked();
          await proceed;
          await work(tx);
        },
        { timeout: 20000 },
      );
      await locked;
      return {
        finish: async () => {
          release();
          await holder;
        },
      };
    }

    it('a reserva espera o lock do quarto e é recusada se ele foi pausado', async () => {
      const { roomId: racedRoom } = await publishProperty(app, owner.cookie);
      const account = await guest();
      const lock = await holdingRoomLock(racedRoom, async (tx) => {
        await tx.room.update({
          where: { id: racedRoom },
          data: { status: RoomStatus.UNAVAILABLE },
        });
      });

      const pending = Promise.resolve(reserve(account, 300, 302, racedRoom));
      await untilBackendWaitsOnLock();
      await lock.finish();

      expect((await pending).status).toBe(404);
      expect(
        await prisma.reservation.count({ where: { roomId: racedRoom } }),
      ).toBe(0);
    });

    it('a pausa do quarto espera o lock e é recusada se uma reserva foi criada', async () => {
      const { roomId: racedRoom } = await publishProperty(app, owner.cookie);
      const account = await guest();
      const lock = await holdingRoomLock(racedRoom, async (tx) => {
        const { id: guestProfileId } = await tx.guestProfile.findUniqueOrThrow({
          where: { userId: account.id },
        });
        await tx.reservation.create({
          data: {
            roomId: racedRoom,
            guestProfileId,
            status: ReservationStatus.AWAITING_PAYMENT,
            checkIn: toDbDate(day(310)),
            checkOut: toDbDate(day(312)),
            guests: 1,
            nightlyPriceCents: 15000,
            totalCents: 30000,
            holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
          },
        });
      });

      const pending = Promise.resolve(
        http()
          .patch(`/owner/rooms/${racedRoom}`)
          .set('Cookie', owner.cookie)
          .send({ status: RoomStatus.UNAVAILABLE }),
      );
      await untilBackendWaitsOnLock();
      await lock.finish();

      expect((await pending).status).toBe(409);
      expect(
        (await prisma.room.findUniqueOrThrow({ where: { id: racedRoom } }))
          .status,
      ).toBe(RoomStatus.AVAILABLE);
    });
  });
});
