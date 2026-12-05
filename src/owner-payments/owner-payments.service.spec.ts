import { createHash } from 'crypto';
import {
  ConflictException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { PaymentTokenCipher } from './payment-token-cipher';
import { OwnerPaymentsService } from './owner-payments.service';

const sessionId = '11111111-1111-4111-8111-111111111111';
const ownerId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';

describe('OwnerPaymentsService', () => {
  const config: Record<string, string> = {
    ACCESS_TOKEN_SECRET: 'access-secret',
    MERCADO_PAGO_API_URL: 'https://api.mercadopago.com',
    MERCADO_PAGO_CLIENT_ID: 'application-id',
    MERCADO_PAGO_CLIENT_SECRET: 'client-secret',
    MERCADO_PAGO_OAUTH_REDIRECT_URI:
      'https://example.com/api/owner/payment-connection/callback',
    MERCADO_PAGO_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    MERCADO_PAGO_TEST_MODE: 'true',
  };
  const environment = {
    get: (name: string) => config[name],
    getOrThrow: (name: string) => config[name],
  } as unknown as EnvironmentService;
  const cipher = new PaymentTokenCipher(environment);
  const db = {
    ownerProfile: { findUnique: jest.fn() },
    authSession: { findUnique: jest.fn() },
    ownerPaymentConnection: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn<Promise<unknown>, [unknown]>(),
      create: jest.fn<Promise<unknown>, [unknown]>(),
    },
    ownerPaymentOAuthAttempt: {
      create: jest.fn<Promise<unknown>, [unknown]>(),
      findUnique: jest.fn(),
      updateMany: jest.fn<Promise<unknown>, [unknown]>(),
    },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  const fetchMock = jest.fn<
    ReturnType<typeof fetch>,
    Parameters<typeof fetch>
  >();
  const originalFetch = global.fetch;
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  let service: OwnerPaymentsService;
  let accessToken: string;

  beforeEach(() => {
    jest.resetAllMocks();
    config.MERCADO_PAGO_TEST_MODE = 'true';
    accessToken = sessionId;
    db.ownerProfile.findUnique.mockResolvedValue({ id: ownerId });
    db.authSession.findUnique.mockResolvedValue({
      id: sessionId,
      userId,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 600000),
      absoluteExpiresAt: new Date(Date.now() + 600000),
      user: { status: 'ACTIVE' },
    });
    db.$transaction.mockImplementation(
      (operation: (tx: typeof db) => unknown) => operation(db),
    );
    db.ownerPaymentConnection.findUnique.mockResolvedValue(null);
    db.ownerPaymentConnection.findFirst.mockImplementation(
      (query: unknown) =>
        db.ownerPaymentConnection.findUnique(query) as Promise<unknown>,
    );
    service = new OwnerPaymentsService(
      db as unknown as PrismaService,
      environment,
      cipher,
    );
    global.fetch = fetchMock;
  });

  afterAll(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('binds an authorization state to the active session and uses PKCE S256', async () => {
    const result = await service.authorize(userId, accessToken);
    const url = new URL(result.authorizationUrl);
    const state = url.searchParams.get('state');
    expect(state).toBeTruthy();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(
      config.MERCADO_PAGO_OAUTH_REDIRECT_URI,
    );
    const createCall = db.ownerPaymentOAuthAttempt.create.mock.calls[0][0] as {
      data: {
        stateHash: string;
        sessionId: string;
        ownerProfileId: string;
        codeVerifierEncrypted: string;
      };
    };
    expect(createCall.data.stateHash).toBe(
      createHash('sha256').update(state!).digest('hex'),
    );
    expect(createCall.data.sessionId).toBe(sessionId);
    expect(createCall.data.ownerProfileId).toBe(ownerId);
    const verifier = cipher.decrypt(createCall.data.codeVerifierEncrypted);
    expect(url.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(verifier).digest('base64url'),
    );
  });

  it('rejects revoked sessions before starting OAuth', async () => {
    db.authSession.findUnique.mockResolvedValue({
      userId,
      revokedAt: new Date(),
    });
    await expect(service.authorize(userId, accessToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(db.ownerPaymentOAuthAttempt.create).not.toHaveBeenCalled();
  });

  it.each(['expired', 'used', 'other-session'])(
    'rejects %s OAuth state without exchanging a code',
    async (scenario) => {
      db.ownerPaymentOAuthAttempt.findUnique.mockResolvedValue({
        id: 'attempt',
        ownerProfileId: ownerId,
        sessionId: scenario === 'other-session' ? 'another-session' : sessionId,
        consumedAt: scenario === 'used' ? new Date() : null,
        expiresAt: new Date(
          Date.now() + (scenario === 'expired' ? -60000 : 60000),
        ),
      });
      await expect(
        service.completeAuthorization(
          userId,
          accessToken,
          'sssssssssssssssssssssssssssssssssssssssssss',
          'code',
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  function validAttempt() {
    db.ownerPaymentOAuthAttempt.findUnique.mockResolvedValue({
      id: 'attempt',
      ownerProfileId: ownerId,
      sessionId,
      consumedAt: null,
      expiresAt: new Date(Date.now() + 60000),
      codeVerifierEncrypted: cipher.encrypt('verifier'),
    });
    db.ownerPaymentOAuthAttempt.updateMany.mockResolvedValue({ count: 1 });
  }

  function tokenResponse(overrides: Record<string, unknown> = {}) {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          user_id: 12345,
          access_token: 'seller-token',
          refresh_token: 'refresh-token',
          expires_in: 3600,
          live_mode: false,
          scope: 'offline_access payments write',
          ...overrides,
        }),
        { status: 200 },
      ),
    );
  }

  it('consumes state once and stores only encrypted seller tokens', async () => {
    validAttempt();
    tokenResponse();
    await service.completeAuthorization(
      userId,
      accessToken,
      'sssssssssssssssssssssssssssssssssssssssssss',
      'code',
    );
    const consumedCall = db.ownerPaymentOAuthAttempt.updateMany.mock
      .calls[0][0] as { where: { consumedAt: null } };
    expect(consumedCall.where.consumedAt).toBeNull();
    const call = db.ownerPaymentConnection.create.mock.calls[0][0] as {
      data: {
        sellerId: string;
        accessTokenEncrypted: string;
        refreshTokenEncrypted: string;
      };
    };
    expect(call.data.sellerId).toBe('12345');
    expect(cipher.decrypt(call.data.accessTokenEncrypted)).toBe('seller-token');
    expect(cipher.decrypt(call.data.refreshTokenEncrypted)).toBe(
      'refresh-token',
    );
    expect(call.data.accessTokenEncrypted).not.toContain('seller-token');
    const request = fetchMock.mock.calls[0][1];
    expect(request?.body).toBeInstanceOf(URLSearchParams);
    expect((request?.body as URLSearchParams).get('test_token')).toBe('true');
  });

  it('does not exchange when a concurrent callback already consumed the state', async () => {
    validAttempt();
    db.ownerPaymentOAuthAttempt.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.completeAuthorization(
        userId,
        accessToken,
        'sssssssssssssssssssssssssssssssssssssssssss',
        'code',
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses production tokens in test mode', async () => {
    validAttempt();
    tokenResponse({ live_mode: true });
    await expect(
      service.completeAuthorization(
        userId,
        accessToken,
        'sssssssssssssssssssssssssssssssssssssssssss',
        'code',
      ),
    ).rejects.toThrow();
    expect(db.ownerPaymentConnection.create).not.toHaveBeenCalled();
  });

  it('accepts an OAuth sandbox token when the provider omits live_mode', async () => {
    validAttempt();
    tokenResponse({ access_token: 'TEST-seller-token', live_mode: undefined });
    await service.completeAuthorization(
      userId,
      sessionId,
      's'.repeat(43),
      'code',
    );
    const { data } = db.ownerPaymentConnection.create.mock.calls[0][0] as {
      data: { accessTokenEncrypted: string };
    };
    expect(cipher.decrypt(data.accessTokenEncrypted)).toBe('TEST-seller-token');
  });

  it.each([
    { access_token: 'APP_USR-live-token', live_mode: undefined },
    { access_token: 'unknown-token', live_mode: undefined },
    { access_token: 'TEST-seller-token', live_mode: null },
    { access_token: 'TEST-seller-token', live_mode: 'false' },
    { access_token: 'TEST-seller-token', live_mode: true },
  ])(
    'rejects ambiguous or contradictory token environments %j',
    async (overrides) => {
      validAttempt();
      tokenResponse(overrides);
      await expect(
        service.completeAuthorization(
          userId,
          sessionId,
          's'.repeat(43),
          'code',
        ),
      ).rejects.toThrow();
      expect(db.ownerPaymentConnection.create).not.toHaveBeenCalled();
    },
  );

  it('stores sandbox connections as non-live in test mode', async () => {
    validAttempt();
    tokenResponse();
    await service.completeAuthorization(
      userId,
      sessionId,
      's'.repeat(43),
      'code',
    );
    const { data } = db.ownerPaymentConnection.create.mock.calls[0][0] as {
      data: { liveMode: boolean };
    };
    expect(data.liveMode).toBe(false);
  });

  it('accepts a production token without live_mode in production mode and stores it as live', async () => {
    config.MERCADO_PAGO_TEST_MODE = 'false';
    validAttempt();
    tokenResponse({ access_token: 'APP_USR-live-token', live_mode: undefined });
    await service.completeAuthorization(
      userId,
      sessionId,
      's'.repeat(43),
      'code',
    );
    const { data } = db.ownerPaymentConnection.create.mock.calls[0][0] as {
      data: { liveMode: boolean; accessTokenEncrypted: string };
    };
    expect(data.liveMode).toBe(true);
    expect(cipher.decrypt(data.accessTokenEncrypted)).toBe(
      'APP_USR-live-token',
    );
    const request = fetchMock.mock.calls[0][1];
    expect((request?.body as URLSearchParams).has('test_token')).toBe(false);
  });

  it.each([
    { access_token: 'TEST-seller-token', live_mode: undefined },
    { access_token: 'APP_USR-live-token', live_mode: false },
    { access_token: 'unknown-token', live_mode: undefined },
  ])(
    'refuses sandbox or ambiguous tokens in production mode %j',
    async (overrides) => {
      config.MERCADO_PAGO_TEST_MODE = 'false';
      validAttempt();
      tokenResponse(overrides);
      await expect(
        service.completeAuthorization(
          userId,
          sessionId,
          's'.repeat(43),
          'code',
        ),
      ).rejects.toThrow();
      expect(db.ownerPaymentConnection.create).not.toHaveBeenCalled();
    },
  );

  it('switches an existing sandbox connection to live when the same seller reauthorizes', async () => {
    config.MERCADO_PAGO_TEST_MODE = 'false';
    validAttempt();
    tokenResponse({ access_token: 'APP_USR-live-token', live_mode: true });
    db.ownerPaymentConnection.findUnique.mockResolvedValue({
      id: 'connection',
      sellerId: '12345',
      liveMode: false,
    });
    await service.completeAuthorization(
      userId,
      sessionId,
      's'.repeat(43),
      'code',
    );
    expect(db.ownerPaymentConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'connection' },
        data: expect.objectContaining({ liveMode: true }) as unknown,
      }),
    );
  });

  it('requires reauthorization when the connection environment differs from the server', async () => {
    config.MERCADO_PAGO_TEST_MODE = 'false';
    const sandbox = {
      id: 'connection',
      sellerId: '12345',
      source: 'OAUTH',
      status: 'CONNECTED',
      liveMode: false,
      accessTokenEncrypted: cipher.encrypt('TEST-seller-token'),
      refreshTokenEncrypted: cipher.encrypt('refresh'),
      expiresAt: new Date(Date.now() + 86400000),
    };
    db.ownerPaymentConnection.findUnique.mockResolvedValue(sandbox);
    await expect(service.getAccessToken('connection')).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.getConnectionForOwner(userId)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.getStatus(userId)).resolves.toMatchObject({
      status: 'REAUTH_REQUIRED',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.ownerPaymentConnection.update).not.toHaveBeenCalled();

    config.MERCADO_PAGO_TEST_MODE = 'true';
    await expect(service.getAccessToken('connection')).resolves.toBe(
      'TEST-seller-token',
    );
  });

  it('refuses changing the receiver identity of an existing owner', async () => {
    validAttempt();
    tokenResponse();
    db.ownerPaymentConnection.findUnique.mockResolvedValue({
      id: 'connection',
      sellerId: '9999',
    });
    await expect(
      service.completeAuthorization(
        userId,
        accessToken,
        'sssssssssssssssssssssssssssssssssssssssssss',
        'code',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(db.ownerPaymentConnection.update).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'seller_identity',
        expectedSellerId: '9999',
        authorizedSellerId: '12345',
      }),
    );
  });

  it('logs only an allowlisted provider error code when token exchange fails', async () => {
    validAttempt();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'private-code seller-token',
        }),
        { status: 400 },
      ),
    );
    await expect(
      service.completeAuthorization(
        userId,
        sessionId,
        's'.repeat(43),
        'private-code',
      ),
    ).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'token_exchange',
        httpStatus: 400,
        providerCode: 'invalid_grant',
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /private-code|seller-token/,
    );
  });

  it('requires a connected account before returning payment metadata', async () => {
    await expect(service.getConnectionForOwner(userId)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('refreshes expired tokens under a row lock and rotates both encrypted values', async () => {
    const connection = {
      id: 'connection',
      sellerId: '12345',
      status: 'CONNECTED',
      liveMode: false,
      accessTokenEncrypted: cipher.encrypt('old-token'),
      refreshTokenEncrypted: cipher.encrypt('old-refresh'),
      expiresAt: new Date(0),
    };
    db.ownerPaymentConnection.findUnique.mockResolvedValue(connection);
    tokenResponse();
    await expect(service.getAccessToken('connection')).resolves.toBe(
      'seller-token',
    );
    expect(db.$queryRaw).toHaveBeenCalled();
    const update = db.ownerPaymentConnection.update.mock.calls[0][0] as {
      data: { accessTokenEncrypted: string; refreshTokenEncrypted: string };
    };
    expect(cipher.decrypt(update.data.accessTokenEncrypted)).toBe(
      'seller-token',
    );
    expect(cipher.decrypt(update.data.refreshTokenEncrypted)).toBe(
      'refresh-token',
    );
  });

  it('marks revoked grants for reconnection and never uses a platform token', async () => {
    db.ownerPaymentConnection.findUnique.mockResolvedValue({
      id: 'connection',
      sellerId: '12345',
      status: 'CONNECTED',
      liveMode: false,
      refreshTokenEncrypted: cipher.encrypt('old-refresh'),
      expiresAt: new Date(0),
    });
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }));
    await expect(service.getAccessToken('connection')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(db.ownerPaymentConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'REAUTH_REQUIRED' },
      }),
    );
  });

  it('disconnects the active connection under the owner lock', async () => {
    db.ownerPaymentConnection.findFirst.mockResolvedValue({ id: 'connection' });
    await expect(service.disconnect(userId)).resolves.toBe('connection');
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.ownerPaymentConnection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ownerProfileId: ownerId,
          status: { in: ['CONNECTED', 'REAUTH_REQUIRED'] },
        },
      }),
    );
    expect(db.ownerPaymentConnection.update).toHaveBeenCalledWith({
      where: { id: 'connection' },
      data: { status: 'DISCONNECTED' },
    });
  });

  it('refuses disconnecting when no account is connected', async () => {
    await expect(service.disconnect(userId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(db.ownerPaymentConnection.update).not.toHaveBeenCalled();
  });

  it('keeps a disconnected connection disconnected when refreshing tokens for pending payments', async () => {
    db.ownerPaymentConnection.findUnique.mockResolvedValue({
      id: 'connection',
      sellerId: '12345',
      status: 'DISCONNECTED',
      liveMode: false,
      accessTokenEncrypted: cipher.encrypt('old-token'),
      refreshTokenEncrypted: cipher.encrypt('old-refresh'),
      expiresAt: new Date(0),
    });
    tokenResponse();
    await expect(service.getAccessToken('connection')).resolves.toBe(
      'seller-token',
    );
    expect(db.ownerPaymentConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'DISCONNECTED' }) as unknown,
      }),
    );
  });

  it('keeps a disconnected connection disconnected when its grant was revoked', async () => {
    db.ownerPaymentConnection.findUnique.mockResolvedValue({
      id: 'connection',
      sellerId: '12345',
      status: 'DISCONNECTED',
      liveMode: false,
      refreshTokenEncrypted: cipher.encrypt('old-refresh'),
      expiresAt: new Date(0),
    });
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }));
    await expect(service.getAccessToken('connection')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(db.ownerPaymentConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'DISCONNECTED' } }),
    );
  });

  it('connects a different account after the previous one was disconnected', async () => {
    validAttempt();
    tokenResponse({ user_id: 67890 });
    await service.completeAuthorization(
      userId,
      sessionId,
      's'.repeat(43),
      'code',
    );
    expect(db.ownerPaymentConnection.findFirst).toHaveBeenNthCalledWith(2, {
      where: { ownerProfileId: ownerId, sellerId: '67890' },
    });
    expect(db.ownerPaymentConnection.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ownerProfileId: ownerId,
          sellerId: '67890',
        }) as unknown,
      }),
    );
  });

  it('reactivates the same disconnected account instead of duplicating it', async () => {
    validAttempt();
    tokenResponse();
    db.ownerPaymentConnection.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'old-connection',
        sellerId: '12345',
        status: 'DISCONNECTED',
      });
    await service.completeAuthorization(
      userId,
      sessionId,
      's'.repeat(43),
      'code',
    );
    expect(db.ownerPaymentConnection.create).not.toHaveBeenCalled();
    expect(db.ownerPaymentConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'old-connection' },
        data: expect.objectContaining({ status: 'CONNECTED' }) as unknown,
      }),
    );
  });

  function testAccount(overrides: Record<string, unknown> = {}) {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 12345,
          site_id: 'MLB',
          tags: ['test_user'],
          ...overrides,
        }),
        { status: 200 },
      ),
    );
    db.ownerProfile.findUnique.mockResolvedValue({
      id: ownerId,
      user: { status: 'ACTIVE' },
    });
  }

  it.each(['false', ''])(
    'blocks test binding when test mode is %s',
    async (mode) => {
      config.MERCADO_PAGO_TEST_MODE = mode;
      await expect(
        service.bindTestCredential(userId, '12345', 'test-token'),
      ).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(db.ownerPaymentConnection.create).not.toHaveBeenCalled();
    },
  );

  it.each([{ tags: [] }, { id: 9999 }, { site_id: 'MLA' }])(
    'rejects incompatible test identity %j',
    async (overrides) => {
      testAccount(overrides);
      await expect(
        service.bindTestCredential(userId, '12345', 'test-token'),
      ).rejects.toThrow();
      expect(db.ownerPaymentConnection.create).not.toHaveBeenCalled();
    },
  );

  it('binds a verified test seller with encrypted access token and no fabricated OAuth grant', async () => {
    testAccount();
    await service.bindTestCredential(userId, '12345', 'test-token');
    const { data } = db.ownerPaymentConnection.create.mock.calls[0][0] as {
      data: {
        source: string;
        refreshTokenEncrypted: null;
        accessTokenEncrypted: string;
      };
    };
    expect(data.source).toBe('TEST_CREDENTIAL');
    expect(data.refreshTokenEncrypted).toBeNull();
    expect(cipher.decrypt(data.accessTokenEncrypted)).toBe('test-token');
    expect(db.$queryRaw).toHaveBeenCalled();
  });

  it.each([
    { source: 'OAUTH', sellerId: '12345' },
    { source: 'TEST_CREDENTIAL', sellerId: '9999' },
  ])(
    'never overwrites an existing receiver or OAuth connection %j',
    async (existing) => {
      testAccount();
      db.ownerPaymentConnection.findUnique.mockResolvedValue(existing);
      await expect(
        service.bindTestCredential(userId, '12345', 'test-token'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(db.ownerPaymentConnection.update).not.toHaveBeenCalled();
    },
  );

  it.each(['false', 'true'])(
    'does not refresh a test credential in mode %s after its local deadline',
    async (mode) => {
      config.MERCADO_PAGO_TEST_MODE = mode;
      db.ownerPaymentConnection.findUnique.mockResolvedValue({
        id: 'connection',
        source: 'TEST_CREDENTIAL',
        status: 'CONNECTED',
        expiresAt: new Date(0),
        refreshTokenEncrypted: null,
      });
      await expect(service.getAccessToken('connection')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('uses a valid test credential only in explicit test mode', async () => {
    db.ownerPaymentConnection.findUnique.mockResolvedValue({
      id: 'connection',
      source: 'TEST_CREDENTIAL',
      status: 'CONNECTED',
      liveMode: false,
      expiresAt: new Date(Date.now() + 86400000),
      accessTokenEncrypted: cipher.encrypt('test-token'),
      refreshTokenEncrypted: null,
    });
    await expect(service.getAccessToken('connection')).resolves.toBe(
      'test-token',
    );
    config.MERCADO_PAGO_TEST_MODE = 'false';
    await expect(service.getAccessToken('connection')).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.getConnectionForOwner(userId)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
