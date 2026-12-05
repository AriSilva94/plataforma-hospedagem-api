import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  toDbDate,
  todayInSaoPaulo,
} from '../src/availability/availability-rules';
import {
  GenderIdentity,
  MediaType,
  Prisma,
  ReservationActor,
  ReservationStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { MediaService } from '../src/media/media.service';
import { TestAccounts, createE2eApp, publishProperty } from './support/e2e';
import { FakeMercadoPagoClient } from './support/fake-mercado-pago';

const addDays = (date: string, days: number): string => {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};

type Account = { id: string; cookie: string };
type ReservationBody = {
  id: string;
  status: ReservationStatus;
  checkIn: string;
  checkOut: string;
  guests: number;
  nights: number;
  nightlyPriceCents: number;
  totalCents: number;
  holdExpiresAt: string;
  pix: { payload: string; encodedImage: string } | null;
  room: Record<string, unknown>;
  cancelledBy: ReservationActor | null;
};

describe('Reservas (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mercadoPago: FakeMercadoPagoClient;
  let accounts: TestAccounts;
  let owner: Account;
  let roomId: string;
  let propertyId: string;
  let otherRoomId: string;
  const today = todayInSaoPaulo();
  const day = (offset: number) => addDays(today, offset);

  beforeAll(async () => {
    ({ app, prisma, mercadoPago } = await createE2eApp());
    accounts = new TestAccounts(app, 'reservations');
    owner = await accounts.create(['OWNER', 'GUEST'], 'Dona de teste');
    await prisma.guestProfile.update({
      where: { userId: owner.id },
      data: { genderIdentity: GenderIdentity.WOMAN },
    });
    ({ roomId, propertyId } = await publishProperty(app, owner.cookie));
    ({ roomId: otherRoomId } = await publishProperty(app, owner.cookie));
  });

  afterAll(async () => {
    await accounts.removeAll();
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  async function guest(
    user: Prisma.UserUpdateInput = {},
    genderIdentity: GenderIdentity | null = GenderIdentity.WOMAN,
  ): Promise<Account> {
    const account = await accounts.create(['GUEST'], 'Hóspede de teste');
    await prisma.guestProfile.update({
      where: { userId: account.id },
      data: { genderIdentity },
    });
    await prisma.user.update({ where: { id: account.id }, data: user });
    return account;
  }

  const reserve = (
    account: Account,
    checkIn: string,
    checkOut: string,
    body: Record<string, unknown> = {},
  ) =>
    http()
      .post('/reservations')
      .set('Cookie', account.cookie)
      .send({ roomId, checkIn, checkOut, guests: 1, ...body });

  it('cria reserva aguardando pagamento com PIX', async () => {
    const account = await guest();
    const before = Date.now();

    const response = await reserve(account, day(10), day(13), { guests: 2 });

    expect(response.status).toBe(201);
    const body = response.body as ReservationBody;
    expect(body).toMatchObject({
      status: ReservationStatus.AWAITING_PAYMENT,
      checkIn: day(10),
      checkOut: day(13),
      guests: 2,
      nights: 3,
      nightlyPriceCents: 15000,
      totalCents: 45000,
      cancelledBy: null,
      room: {
        id: roomId,
        title: 'Suíte',
        propertyId,
        propertyTitle: 'Casa Teste',
        city: 'São Paulo',
        state: 'SP',
        coverUrl: expect.stringContaining('https://media.test/') as string,
        coverType: MediaType.IMAGE,
      },
    });
    const qr = [...mercadoPago.orders.values()].find(
      (code) => code.reservationId === body.id,
    );
    expect(qr).toMatchObject({
      amountCents: 45000,
      payerEmail: (
        await prisma.user.findUniqueOrThrow({ where: { id: account.id } })
      ).email,
      payerFirstName: 'Hóspede',
    });
    expect(body.pix).toEqual({
      payload: qr?.qrCode,
      encodedImage: qr?.qrCodeBase64,
    });
    const holdMs = new Date(body.holdExpiresAt).getTime() - before;
    expect(holdMs).toBeGreaterThan(29 * 60 * 1000);
    expect(holdMs).toBeLessThan(31 * 60 * 1000);
    const stored = await prisma.reservation.findUniqueOrThrow({
      where: { id: body.id },
    });
    expect(stored.paymentOrderId).toBe(qr?.id);
  });

  it('envia o título longo do quarto inteiro na descrição do PIX', async () => {
    const account = await guest();
    const original = await prisma.room.findUniqueOrThrow({
      where: { id: otherRoomId },
    });
    await prisma.room.update({
      where: { id: otherRoomId },
      data: { title: 'Suíte master com varanda e vista para o mar' },
    });

    try {
      const response = await reserve(account, day(40), day(42), {
        roomId: otherRoomId,
      });

      expect(response.status).toBe(201);
      const qr = [...mercadoPago.orders.values()].find(
        (code) => code.reservationId === (response.body as ReservationBody).id,
      );
      expect(qr?.description).toBe(
        `Reserva Suíte master com varanda e vista para o mar ${day(40)} a ${day(42)}`,
      );
    } finally {
      await prisma.room.update({
        where: { id: otherRoomId },
        data: { title: original.title },
      });
    }
  });

  it('exige autenticação', async () => {
    await http()
      .post('/reservations')
      .send({ roomId, checkIn: day(5), checkOut: day(6), guests: 1 })
      .expect(401);
  });

  it('recusa hóspede sem os pré-requisitos', async () => {
    const forbidden = async (account: Account, message: string) => {
      const response = await reserve(account, day(5), day(6));
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ message });
    };
    await forbidden(
      await accounts.create(['OWNER']),
      'Adicione o perfil de hóspede para reservar.',
    );
    await forbidden(
      await guest({}, null),
      'Informe seu público no perfil de hóspede para reservar.',
    );
    await forbidden(
      await guest({}, GenderIdentity.MAN),
      'Este quarto não aceita o público do seu perfil.',
    );
    await forbidden(
      await guest({ emailVerifiedAt: null }),
      'Confirme seu e-mail para reservar.',
    );
    await forbidden(
      await guest({ phone: null }),
      'Preencha telefone, data de nascimento, cidade e estado no seu perfil para reservar.',
    );
    await forbidden(
      owner,
      'Você não pode reservar um quarto do seu próprio imóvel.',
    );
  });

  it('recusa período e hóspedes inválidos', async () => {
    const account = await guest();
    await reserve(account, day(5), day(6), { guests: 3 }).expect(400);
    await reserve(account, day(5), day(6), { guests: 0 }).expect(400);
    await reserve(account, day(5), day(5)).expect(400);
    await reserve(account, day(6), day(5)).expect(400);
    await reserve(account, day(-1), day(1)).expect(400);
    await reserve(account, day(5), '2026-02-30').expect(400);
    await reserve(account, day(5), day(400)).expect(400);
    await reserve(account, day(5), day(6), { roomId: randomUUID() }).expect(
      404,
    );
  });

  it('recusa período com dia bloqueado, inclusive o de saída', async () => {
    await prisma.roomBlockedDate.create({
      data: { roomId, date: toDbDate(day(40)) },
    });
    await reserve(await guest(), day(38), day(40)).expect(409);
  });

  it('recusa noites ocupadas e libera o dia de saída', async () => {
    await reserve(await guest(), day(20), day(22)).expect(201);
    await reserve(await guest(), day(21), day(23)).expect(409);
    await reserve(await guest(), day(18), day(20)).expect(201);
    await reserve(await guest(), day(22), day(24)).expect(201);
  });

  it('recusa segunda reserva aguardando pagamento do mesmo hóspede', async () => {
    const account = await guest();
    await reserve(account, day(50), day(51)).expect(201);
    await reserve(account, day(52), day(53)).expect(409);
  });

  it('limita reservas expiradas nas últimas 24h', async () => {
    const account = await guest();
    const { id: guestProfileId } = await prisma.guestProfile.findUniqueOrThrow({
      where: { userId: account.id },
    });
    await prisma.reservation.createMany({
      data: Array.from({ length: 5 }, () => ({
        roomId,
        guestProfileId,
        status: ReservationStatus.EXPIRED,
        checkIn: toDbDate(day(60)),
        checkOut: toDbDate(day(61)),
        guests: 1,
        nightlyPriceCents: 15000,
        totalCents: 15000,
        holdExpiresAt: new Date(),
      })),
    });
    await reserve(account, day(60), day(61)).expect(429);
  });

  it('cancela a reserva e responde 502 quando o Asaas falha', async () => {
    const account = await guest();
    mercadoPago.failOrderCreation = true;
    try {
      const response = await reserve(account, day(70), day(71));
      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        message: 'Não foi possível gerar o pagamento. Tente novamente.',
      });
    } finally {
      mercadoPago.failOrderCreation = false;
    }
    const stored = await prisma.reservation.findFirstOrThrow({
      where: { guestProfile: { userId: account.id } },
    });
    expect(stored).toMatchObject({
      status: ReservationStatus.CANCELLED,
      cancelledBy: ReservationActor.SYSTEM,
    });
    expect(stored.cancelledAt).toBeInstanceOf(Date);
    await reserve(await guest(), day(70), day(71)).expect(201);
  });

  it('cancela a reserva e apaga o QR quando os dados do PIX não são gravados', async () => {
    const account = await guest();
    const update = prisma.reservation.update.bind(prisma.reservation);
    const spy = jest
      .spyOn(prisma.reservation, 'update')
      .mockImplementationOnce(() => {
        throw new Error('Falha simulada ao gravar o PIX');
      })
      .mockImplementation(update);
    try {
      const response = await reserve(account, day(75), day(76));
      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({
        message: 'Não foi possível gerar o pagamento. Tente novamente.',
      });
    } finally {
      spy.mockRestore();
    }
    const stored = await prisma.reservation.findFirstOrThrow({
      where: { guestProfile: { userId: account.id } },
    });
    expect(stored).toMatchObject({
      status: ReservationStatus.CANCELLED,
      cancelledBy: ReservationActor.SYSTEM,
      paymentOrderId: null,
    });
    expect(stored.cancelledAt).toBeInstanceOf(Date);
    const qr = [...mercadoPago.orders.values()].find(
      (code) => code.reservationId === stored.id,
    );
    expect(mercadoPago.cancelled).toContain(qr?.id);
    await reserve(await guest(), day(75), day(76)).expect(201);
  });

  it('mantém a reserva e o QR quando a falha acontece depois de gravar o PIX', async () => {
    const account = await guest();
    const spy = jest
      .spyOn(app.get(MediaService), 'cover')
      .mockImplementationOnce(() => {
        throw new Error('Falha simulada ao montar a resposta');
      });
    try {
      const response = await reserve(account, day(77), day(78));
      expect(response.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const stored = await prisma.reservation.findFirstOrThrow({
      where: { guestProfile: { userId: account.id } },
    });
    expect(stored.status).toBe(ReservationStatus.AWAITING_PAYMENT);
    expect(stored.paymentOrderId).not.toBeNull();
    expect(mercadoPago.cancelled).not.toContain(stored.paymentOrderId);
  });

  it('aceita só uma de duas reservas simultâneas nas mesmas datas', async () => {
    const [first, second] = await Promise.all([guest(), guest()]);
    const responses = await Promise.all([
      reserve(first, day(80), day(82)),
      reserve(second, day(80), day(82)),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it('aceita só uma de duas reservas simultâneas do mesmo hóspede', async () => {
    const account = await guest();
    const responses = await Promise.all([
      reserve(account, day(90), day(91)),
      reserve(account, day(90), day(91), { roomId: otherRoomId }),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it('mostra a reserva ao hóspede e ao proprietário, e esconde de terceiros', async () => {
    const account = await guest();
    const created = await reserve(account, day(100), day(102)).expect(201);
    const { id } = created.body as ReservationBody;
    const get = (cookie: string) =>
      http().get(`/reservations/${id}`).set('Cookie', cookie);

    const asGuest = await get(account.cookie).expect(200);
    expect((asGuest.body as ReservationBody).pix).not.toBeNull();
    const asOwner = await get(owner.cookie).expect(200);
    expect(asOwner.body).toMatchObject({ id, pix: null });
    await get((await guest()).cookie).expect(404);

    const list = await http()
      .get('/reservations')
      .set('Cookie', account.cookie)
      .expect(200);
    expect(list.body).toEqual({ items: [asGuest.body] });
  });
});
