import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { TokenService } from '../src/auth/token.service';
import { PrismaService } from '../src/infrastructure/prisma/prisma.service';
import { OwnerPaymentsService } from '../src/owner-payments/owner-payments.service';
import { PaymentTokenCipher } from '../src/owner-payments/payment-token-cipher';
import { TestAccounts, connectTestOwner, createE2eApp } from './support/e2e';

describe('OAuth de recebimentos do proprietário (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let accounts: TestAccounts;
  let service: OwnerPaymentsService;
  let cipher: PaymentTokenCipher;
  let owner: { id: string; cookie: string };
  let sessionId: string;
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeAll(async () => {
    process.env.MERCADO_PAGO_CLIENT_ID = 'e2e-app';
    process.env.MERCADO_PAGO_CLIENT_SECRET = 'e2e-client-secret';
    process.env.MERCADO_PAGO_OAUTH_REDIRECT_URI =
      'https://example.test/api/owner/payment-connection/callback';
    ({ app, prisma } = await createE2eApp());
    accounts = new TestAccounts(app, 'owner-oauth');
    service = app.get(OwnerPaymentsService);
    cipher = app.get(PaymentTokenCipher);
  });

  beforeEach(async () => {
    owner = await accounts.create(['OWNER'], 'Proprietária OAuth', false);
    const auth = await app
      .get(TokenService)
      .authenticateSession(owner.cookie.slice('access_token='.length));
    sessionId = auth.sessionId;
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => fetchSpy.mockRestore());

  afterAll(async () => {
    await accounts.removeAll();
    await app.close();
  });

  async function authorizationState(): Promise<string> {
    const result = await request(app.getHttpServer())
      .post('/owner/payment-connection/authorize')
      .set('Cookie', owner.cookie)
      .expect(200);
    const { authorizationUrl } = result.body as { authorizationUrl: string };
    return new URL(authorizationUrl).searchParams.get('state')!;
  }

  function respondTokens(
    sellerId: string,
    overrides: Record<string, unknown> = {},
  ) {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            user_id: sellerId,
            access_token: 'rotated-seller-token',
            refresh_token: 'rotated-refresh-token',
            expires_in: 3600,
            live_mode: false,
            scope: 'offline_access payments write',
            ...overrides,
          }),
          { status: 200 },
        ),
      ),
    );
  }

  it('converts the same temporary seller to OAuth when a sandbox token omits live_mode', async () => {
    const profile = await prisma.ownerProfile.findUniqueOrThrow({
      where: { userId: owner.id },
    });
    const sellerId = String(Date.now());
    await prisma.ownerPaymentConnection.create({
      data: {
        ownerProfileId: profile.id,
        sellerId,
        source: 'TEST_CREDENTIAL',
        status: 'REAUTH_REQUIRED',
        accessTokenEncrypted: cipher.encrypt('old-test-token'),
        refreshTokenEncrypted: null,
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    const state = await authorizationState();
    respondTokens(sellerId, {
      access_token: 'TEST-authorized-seller',
      live_mode: undefined,
    });
    const result = await request(app.getHttpServer())
      .get('/owner/payment-connection/callback')
      .query({ state, code: 'sandbox-authorization-code' })
      .set('Cookie', owner.cookie)
      .expect(302);
    expect(
      new URL(result.headers.location).searchParams.get('connection'),
    ).toBe('connected');
    const connection = await prisma.ownerPaymentConnection.findUniqueOrThrow({
      where: { sellerId },
    });
    expect(connection.source).toBe('OAUTH');
    expect(connection.status).toBe('CONNECTED');
    expect(cipher.decrypt(connection.accessTokenEncrypted)).toBe(
      'TEST-authorized-seller',
    );
    const status = await request(app.getHttpServer())
      .get('/owner/payment-connection')
      .set('Cookie', owner.cookie)
      .expect(200);
    expect((status.body as { testConnection: boolean }).testConnection).toBe(
      false,
    );
  });

  it('consumes a state only once under concurrent callbacks and encrypts the stored credentials', async () => {
    const state = await authorizationState();
    respondTokens(String(Date.now()));
    const results = await Promise.allSettled([
      service.completeAuthorization(
        owner.id,
        sessionId,
        state,
        'authorization-code',
      ),
      service.completeAuthorization(
        owner.id,
        sessionId,
        state,
        'authorization-code',
      ),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const connection = await prisma.ownerPaymentConnection.findFirstOrThrow({
      where: { ownerProfile: { userId: owner.id } },
    });
    expect(connection.accessTokenEncrypted).not.toContain(
      'rotated-seller-token',
    );
    expect(cipher.decrypt(connection.accessTokenEncrypted)).toBe(
      'rotated-seller-token',
    );
    if (!connection.refreshTokenEncrypted)
      throw new Error('OAuth sem refresh token');
    expect(cipher.decrypt(connection.refreshTokenEncrypted)).toBe(
      'rotated-refresh-token',
    );
    const status = await request(app.getHttpServer())
      .get('/owner/payment-connection')
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(Object.keys(status.body as object).sort()).toEqual([
      'expiresAt',
      'sellerId',
      'status',
      'testConnection',
    ]);
  });

  it('refuses state reuse from another authenticated session of the same owner', async () => {
    const state = await authorizationState();
    const tokens = await app
      .get(TokenService)
      .createSession({ id: owner.id, roles: ['OWNER'] });
    const other = await app
      .get(TokenService)
      .authenticateSession(tokens.accessToken);
    await expect(
      service.completeAuthorization(
        owner.id,
        other.sessionId,
        state,
        'authorization-code',
      ),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      await prisma.ownerPaymentConnection.count({
        where: { ownerProfile: { userId: owner.id } },
      }),
    ).toBe(0);
  });

  it('serializes concurrent refreshes so the rotating refresh token is exchanged once', async () => {
    const connection = await connectTestOwner(app, owner.id);
    await prisma.ownerPaymentConnection.update({
      where: { id: connection.id },
      data: { expiresAt: new Date(0) },
    });
    respondTokens(connection.sellerId);
    const tokens = await Promise.all([
      service.getAccessToken(connection.id),
      service.getAccessToken(connection.id),
    ]);
    expect(tokens).toEqual(['rotated-seller-token', 'rotated-seller-token']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const updated = await prisma.ownerPaymentConnection.findUniqueOrThrow({
      where: { id: connection.id },
    });
    if (!updated.refreshTokenEncrypted)
      throw new Error('OAuth sem refresh token');
    expect(cipher.decrypt(updated.refreshTokenEncrypted)).toBe(
      'rotated-refresh-token',
    );
  });

  it('persists the reauthorization state after a rejected refresh', async () => {
    const connection = await connectTestOwner(app, owner.id);
    await prisma.ownerPaymentConnection.update({
      where: { id: connection.id },
      data: { expiresAt: new Date(0) },
    });
    fetchSpy.mockResolvedValue(new Response('{}', { status: 401 }));
    await expect(service.getAccessToken(connection.id)).rejects.toThrow();
    const updated = await prisma.ownerPaymentConnection.findUniqueOrThrow({
      where: { id: connection.id },
    });
    expect(updated.status).toBe('REAUTH_REQUIRED');
  });
});
