import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  NotificationType,
  ReservationStatus,
  UserStatus,
} from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { NotificationAudience } from '../src/notifications/notification-audience';
import { NotificationsService } from '../src/notifications/notifications.service';
import {
  TestAccounts,
  createE2eApp,
  publishProperty,
  waitFor,
} from './support/e2e';

type SentMail = { to: string; subject: string; text: string; html: string };
type ListBody = {
  unread: number;
  items: {
    id: string;
    type: string;
    message: string;
    readAt: string | null;
    audience: string;
  }[];
};

const { sentMail } = jest.requireMock<{ sentMail: SentMail[] }>('nodemailer');

describe('Notificações (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let notifications: NotificationsService;
  let accounts: TestAccounts;
  let owner: { id: string; email: string; cookie: string };
  let guest: { id: string; email: string; cookie: string };
  let other: { id: string; email: string; cookie: string };
  let reservationId: string;

  beforeAll(async () => {
    ({ app, prisma } = await createE2eApp());
    notifications = app.get(NotificationsService);
    accounts = new TestAccounts(app, 'notifications');
  });

  beforeEach(async () => {
    sentMail.length = 0;
    owner = await accounts.create(['OWNER']);
    guest = await accounts.create(['GUEST']);
    other = await accounts.create(['GUEST']);
    const { roomId } = await publishProperty(app, owner.cookie, {
      room: { title: 'Suíte Azul' },
    });
    const profile = await prisma.guestProfile.findUniqueOrThrow({
      where: { userId: guest.id },
    });
    const reservation = await prisma.reservation.create({
      data: {
        roomId,
        guestProfileId: profile.id,
        status: ReservationStatus.CONFIRMED,
        checkIn: new Date('2030-01-10T00:00:00Z'),
        checkOut: new Date('2030-01-12T00:00:00Z'),
        guests: 1,
        nightlyPriceCents: 10000,
        totalCents: 20000,
        holdExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    });
    reservationId = reservation.id;
  });

  afterAll(async () => {
    await accounts.removeAll();
    await app.close();
  });

  const notify = (userId: string, type: NotificationType, count = 1) =>
    prisma.$transaction((tx) =>
      notifications.notify(
        tx,
        Array.from({ length: count }, () => ({ userId, type, reservationId })),
      ),
    );

  const list = async (cookie: string) =>
    (
      await request(app.getHttpServer())
        .get('/notifications')
        .set('Cookie', cookie)
        .expect(200)
    ).body as ListBody;

  it('lista a notificação criada com o texto exato', async () => {
    await notify(guest.id, NotificationType.RESERVATION_CONFIRMED);

    const body = await list(guest.cookie);

    expect(body.unread).toBe(1);
    expect(body.items[0].message).toBe(
      'Reserva confirmada: Suíte Azul, 10/01 a 12/01.',
    );
  });

  it.each([
    [NotificationType.RESERVATION_RECEIVED, NotificationAudience.OWNER],
    [NotificationType.RESERVATION_CONFIRMED, NotificationAudience.GUEST],
    [NotificationType.RESERVATION_EXPIRED, NotificationAudience.GUEST],
    [NotificationType.PAYMENT_REFUNDED, NotificationAudience.GUEST],
  ])('classifica %s como %s', async (type, audience) => {
    const recipient = audience === NotificationAudience.OWNER ? owner : guest;
    await notify(recipient.id, type);

    const body = await list(recipient.cookie);

    expect(body.items[0].audience).toBe(audience);
  });

  it('classifica o cancelamento pelo destinatário da reserva', async () => {
    await notify(guest.id, NotificationType.RESERVATION_CANCELLED);
    await notify(owner.id, NotificationType.RESERVATION_CANCELLED);

    expect((await list(guest.cookie)).items[0].audience).toBe(
      NotificationAudience.GUEST,
    );
    expect((await list(owner.cookie)).items[0].audience).toBe(
      NotificationAudience.OWNER,
    );
  });

  it('marca todas como lidas', async () => {
    await notify(guest.id, NotificationType.RESERVATION_EXPIRED, 2);

    await request(app.getHttpServer())
      .post('/notifications/read')
      .set('Cookie', guest.cookie)
      .expect(204);

    const body = await list(guest.cookie);
    expect(body.unread).toBe(0);
    expect(body.items.every((item) => item.readAt !== null)).toBe(true);
  });

  it('não mostra notificações de outro usuário', async () => {
    await notify(guest.id, NotificationType.PAYMENT_REFUNDED);

    expect(await list(other.cookie)).toEqual({ unread: 0, items: [] });
  });

  it('não marca como lidas as notificações de outro usuário', async () => {
    await notify(guest.id, NotificationType.PAYMENT_REFUNDED);

    await request(app.getHttpServer())
      .post('/notifications/read')
      .set('Cookie', other.cookie)
      .expect(204);

    expect((await list(guest.cookie)).unread).toBe(1);
  });

  it('retorna 20 itens mas conta todas as não lidas', async () => {
    await notify(guest.id, NotificationType.RESERVATION_CANCELLED, 22);

    const body = await list(guest.cookie);

    expect(body.items).toHaveLength(20);
    expect(body.unread).toBe(22);
  });

  it('envia o e-mail da notificação enfileirada', async () => {
    const ids = await notify(guest.id, NotificationType.RESERVATION_CONFIRMED);

    await notifications.dispatch(ids);
    await waitFor(() => sentMail.length > 0);

    expect(sentMail[0]).toMatchObject({
      to: guest.email,
      subject: 'Reserva confirmada: Suíte Azul, 10/01 a 12/01.',
    });
  });

  it('ignora a notificação de usuário inativo', async () => {
    await prisma.user.update({
      where: { id: guest.id },
      data: { status: UserStatus.INACTIVE },
    });
    const ids = await notify(guest.id, NotificationType.RESERVATION_CONFIRMED);
    const [active] = await notify(other.id, NotificationType.PAYMENT_REFUNDED);

    await notifications.dispatch(ids);
    await notifications.dispatch([active]);
    await waitFor(() => sentMail.length > 0);

    expect(sentMail.map((mail) => mail.to)).toEqual([other.email]);
  });

  it('escapa o título do quarto no HTML do e-mail', async () => {
    const title = `<b>x</b>&"'`;
    const { roomId } = await prisma.reservation.findUniqueOrThrow({
      where: { id: reservationId },
    });
    await prisma.room.update({ where: { id: roomId }, data: { title } });
    const ids = await notify(guest.id, NotificationType.PAYMENT_REFUNDED);

    await notifications.dispatch(ids);
    await waitFor(() => sentMail.length > 0);

    const [mail] = sentMail;
    expect(mail.html).toContain('&lt;b&gt;x&lt;/b&gt;&amp;&quot;&#39;');
    expect(mail.html).not.toContain('<b>x</b>');
    expect(mail.text).toContain(title);
  });
});
