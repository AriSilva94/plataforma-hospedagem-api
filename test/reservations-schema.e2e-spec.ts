import { INestApplication } from '@nestjs/common';
import { App } from 'supertest/types';
import { ReservationStatus } from '../src/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { TestAccounts, createE2eApp, publishProperty } from './support/e2e';

describe('Schema de reservas (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let accounts: TestAccounts;
  let roomId: string;
  let guestProfileId: string;

  beforeAll(async () => {
    ({ app, prisma } = await createE2eApp());
    accounts = new TestAccounts(app, 'reservations-schema');
  });

  beforeEach(async () => {
    const owner = await accounts.create(['OWNER', 'GUEST']);
    ({ roomId } = await publishProperty(app, owner.cookie));
    const profile = await prisma.guestProfile.findUniqueOrThrow({
      where: { userId: owner.id },
    });
    guestProfileId = profile.id;
  });

  afterAll(async () => {
    await accounts.removeAll();
    await app.close();
  });

  const hold = (
    checkIn: string,
    checkOut: string,
    status: ReservationStatus = ReservationStatus.AWAITING_PAYMENT,
  ) =>
    prisma.reservation.create({
      data: {
        roomId,
        guestProfileId,
        status,
        checkIn: new Date(`${checkIn}T00:00:00Z`),
        checkOut: new Date(`${checkOut}T00:00:00Z`),
        guests: 1,
        nightlyPriceCents: 10000,
        totalCents: 20000,
        holdExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    });

  it('recusa duas reservas que seguram datas sobrepostas no mesmo quarto', async () => {
    await hold('2030-01-10', '2030-01-12');
    await expect(hold('2030-01-11', '2030-01-13')).rejects.toThrow(
      'reservations_no_overlap',
    );
  });

  it('permite checkout no dia em que outra começa', async () => {
    await hold('2030-01-10', '2030-01-12');
    await expect(hold('2030-01-12', '2030-01-14')).resolves.toBeDefined();
  });

  it('ignora reservas que não seguram datas', async () => {
    await hold('2030-01-10', '2030-01-12', ReservationStatus.EXPIRED);
    await expect(hold('2030-01-11', '2030-01-13')).resolves.toBeDefined();
  });
});
