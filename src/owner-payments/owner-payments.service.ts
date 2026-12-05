import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import {
  OwnerPaymentConnectionSource,
  OwnerPaymentConnectionStatus,
  Prisma,
} from '../generated/prisma/client';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { PaymentTokenCipher } from './payment-token-cipher';
import { recordOAuthFailure } from './oauth-diagnostics';

const ACTIVE_STATUSES = [
  OwnerPaymentConnectionStatus.CONNECTED,
  OwnerPaymentConnectionStatus.REAUTH_REQUIRED,
];
const OAUTH_LIFETIME_MS = 10 * 60 * 1000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;

type Tokens = {
  accessToken: string;
  refreshToken: string;
  sellerId: string;
  expiresAt: Date;
  liveMode: boolean;
};

class OAuthRequestError extends Error {
  constructor(readonly status: number) {
    super('Não foi possível autorizar a conexão com o Mercado Pago.');
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const environmentFromTokenPrefix = (
  accessToken: string,
  testMode: boolean,
): boolean | undefined => {
  if (accessToken.startsWith('TEST-')) return false;
  if (accessToken.startsWith('APP_USR-') && !testMode) return true;
  return undefined;
};

const stateHash = (state: string): string =>
  createHash('sha256').update(state).digest('hex');

@Injectable()
export class OwnerPaymentsService {
  private readonly logger = new Logger(OwnerPaymentsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly environment: EnvironmentService,
    private readonly cipher: PaymentTokenCipher,
  ) {}

  async getStatus(userId: string) {
    const owner = await this.owner(userId);
    const connection = await this.prisma.ownerPaymentConnection.findFirst({
      where: { ownerProfileId: owner.id, status: { in: ACTIVE_STATUSES } },
      select: {
        status: true,
        sellerId: true,
        expiresAt: true,
        source: true,
        liveMode: true,
      },
    });
    return connection
      ? {
          status: this.usable(connection)
            ? connection.status
            : ('REAUTH_REQUIRED' as const),
          testConnection:
            connection.source === OwnerPaymentConnectionSource.TEST_CREDENTIAL,
          sellerId: connection.sellerId,
          expiresAt: connection.expiresAt.toISOString(),
        }
      : { status: 'NOT_CONNECTED' as const, sellerId: null, expiresAt: null };
  }

  async getConnectionForOwner(
    userId: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const owner = await this.owner(userId);
    await client.$queryRaw`SELECT id FROM owner_payment_connections WHERE owner_profile_id = ${owner.id}::uuid AND status = ${OwnerPaymentConnectionStatus.CONNECTED}::"OwnerPaymentConnectionStatus" FOR SHARE`;
    const connection = await client.ownerPaymentConnection.findFirst({
      where: { ownerProfileId: owner.id, status: { in: ACTIVE_STATUSES } },
      select: {
        id: true,
        sellerId: true,
        status: true,
        expiresAt: true,
        source: true,
        liveMode: true,
      },
    });
    if (
      !connection ||
      connection.status !== OwnerPaymentConnectionStatus.CONNECTED ||
      !this.usable(connection)
    ) {
      throw this.connectionRequired();
    }
    return connection;
  }

  async bindTestCredential(
    userId: string,
    sellerId: string,
    accessToken: string,
  ): Promise<void> {
    if (this.environment.get('MERCADO_PAGO_TEST_MODE') !== 'true') {
      throw new ForbiddenException(
        'Vínculo manual permitido somente em modo de teste explícito.',
      );
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        userId,
      ) ||
      !/^[1-9]\d*$/.test(sellerId) ||
      !accessToken ||
      /\s/.test(accessToken)
    ) {
      throw new ForbiddenException(
        'Informe o usuário local, vendedor e credencial de teste válidos.',
      );
    }
    let data: unknown;
    try {
      const response = await fetch('https://api.mercadopago.com/users/me', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('identity_unavailable');
      data = await response.json();
    } catch {
      throw new ServiceUnavailableException(
        'Não foi possível validar a credencial de teste no Mercado Pago.',
      );
    }
    if (
      !record(data) ||
      String(data.id) !== sellerId ||
      data.site_id !== 'MLB' ||
      !Array.isArray(data.tags) ||
      !data.tags.includes('test_user')
    ) {
      throw new ForbiddenException(
        'A credencial deve pertencer ao vendedor de teste brasileiro informado.',
      );
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        const owner = await tx.ownerProfile.findUnique({
          where: { userId },
          include: { user: { select: { status: true } } },
        });
        if (!owner || owner.user.status !== 'ACTIVE')
          throw new ForbiddenException(
            'Proprietário local ativo não encontrado.',
          );
        await tx.$queryRaw`SELECT id FROM owner_profiles WHERE id = ${owner.id}::uuid FOR UPDATE`;
        const existing = await this.reusableConnection(tx, owner.id, sellerId);
        if (
          existing &&
          (existing.source !== OwnerPaymentConnectionSource.TEST_CREDENTIAL ||
            existing.sellerId !== sellerId)
        ) {
          throw new ConflictException(
            'O vínculo de teste não pode substituir uma conexão OAuth ou trocar o recebedor.',
          );
        }
        const values = {
          source: OwnerPaymentConnectionSource.TEST_CREDENTIAL,
          accessTokenEncrypted: this.cipher.encrypt(accessToken),
          refreshTokenEncrypted: null,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          status: OwnerPaymentConnectionStatus.CONNECTED,
        };
        if (existing) {
          await tx.ownerPaymentConnection.update({
            where: { id: existing.id },
            data: values,
          });
        } else {
          await tx.ownerPaymentConnection.create({
            data: { ownerProfileId: owner.id, sellerId, ...values },
          });
        }
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'Esta conta Mercado Pago já está vinculada a outro proprietário.',
        );
      }
      throw error;
    }
  }

  async authorize(userId: string, sessionId: string) {
    const owner = await this.owner(userId);
    await this.assertSession(this.prisma, userId, sessionId);
    const redirectUri = this.redirectUri();
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(64).toString('base64url');
    await this.prisma.ownerPaymentOAuthAttempt.create({
      data: {
        ownerProfileId: owner.id,
        sessionId,
        stateHash: stateHash(state),
        codeVerifierEncrypted: this.cipher.encrypt(verifier),
        expiresAt: new Date(Date.now() + OAUTH_LIFETIME_MS),
      },
    });
    const authorizationUrl = new URL(
      'https://auth.mercadopago.com.br/authorization',
    );
    authorizationUrl.searchParams.set(
      'client_id',
      this.environment.getOrThrow('MERCADO_PAGO_CLIENT_ID'),
    );
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('platform_id', 'mp');
    authorizationUrl.searchParams.set('redirect_uri', redirectUri);
    authorizationUrl.searchParams.set('state', state);
    authorizationUrl.searchParams.set(
      'code_challenge',
      createHash('sha256').update(verifier).digest('base64url'),
    );
    authorizationUrl.searchParams.set('code_challenge_method', 'S256');
    return { authorizationUrl: authorizationUrl.toString() };
  }

  async completeAuthorization(
    userId: string,
    sessionId: string,
    state: string,
    code: string,
  ): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length > 2048) {
      throw new UnauthorizedException('Autorização inválida ou expirada.');
    }
    const owner = await this.owner(userId);
    await this.assertSession(this.prisma, userId, sessionId);
    const attempt = await this.prisma.ownerPaymentOAuthAttempt.findUnique({
      where: { stateHash: stateHash(state) },
    });
    const now = new Date();
    if (
      !attempt ||
      attempt.ownerProfileId !== owner.id ||
      attempt.sessionId !== sessionId ||
      attempt.consumedAt ||
      attempt.expiresAt <= now
    ) {
      throw new UnauthorizedException('Autorização inválida ou expirada.');
    }
    const consumed = await this.prisma.ownerPaymentOAuthAttempt.updateMany({
      where: { id: attempt.id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) {
      throw new UnauthorizedException('Autorização inválida ou expirada.');
    }
    const tokens = await this.exchange({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri(),
      code_verifier: this.cipher.decrypt(attempt.codeVerifierEncrypted),
    });
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM owner_profiles WHERE id = ${owner.id}::uuid FOR UPDATE`;
        await this.assertSession(tx, userId, sessionId);
        const existing = await this.reusableConnection(
          tx,
          owner.id,
          tokens.sellerId,
        );
        if (existing && existing.sellerId !== tokens.sellerId) {
          recordOAuthFailure(this.logger, {
            stage: 'seller_identity',
            expectedSellerId: existing.sellerId,
            authorizedSellerId: tokens.sellerId,
          });
          throw new ConflictException(
            'Reconecte a mesma conta Mercado Pago já vinculada.',
          );
        }
        const data = this.encryptedTokens(tokens);
        if (existing) {
          await tx.ownerPaymentConnection.update({
            where: { id: existing.id },
            data,
          });
        } else {
          await tx.ownerPaymentConnection.create({
            data: {
              ownerProfileId: owner.id,
              sellerId: tokens.sellerId,
              ...data,
            },
          });
        }
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'Esta conta Mercado Pago já está vinculada a outro proprietário.',
        );
      }
      throw error;
    }
  }

  async getAccessToken(connectionId: string): Promise<string> {
    const accessToken = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM owner_payment_connections WHERE id = ${connectionId}::uuid FOR UPDATE`;
        const connection = await tx.ownerPaymentConnection.findUnique({
          where: { id: connectionId },
        });
        if (
          !connection ||
          connection.status === OwnerPaymentConnectionStatus.REAUTH_REQUIRED ||
          !this.usable(connection)
        ) {
          return null;
        }
        const failureStatus =
          connection.status === OwnerPaymentConnectionStatus.DISCONNECTED
            ? connection.status
            : OwnerPaymentConnectionStatus.REAUTH_REQUIRED;
        if (
          connection.source === OwnerPaymentConnectionSource.TEST_CREDENTIAL
        ) {
          return this.cipher.decrypt(connection.accessTokenEncrypted);
        }
        if (connection.expiresAt.getTime() > Date.now() + REFRESH_MARGIN_MS) {
          return this.cipher.decrypt(connection.accessTokenEncrypted);
        }
        try {
          if (!connection.refreshTokenEncrypted) return null;
          const tokens = await this.exchange({
            grant_type: 'refresh_token',
            refresh_token: this.cipher.decrypt(
              connection.refreshTokenEncrypted,
            ),
          });
          if (tokens.sellerId !== connection.sellerId) {
            await tx.ownerPaymentConnection.update({
              where: { id: connectionId },
              data: { status: failureStatus },
            });
            return null;
          }
          await tx.ownerPaymentConnection.update({
            where: { id: connectionId },
            data: {
              ...this.encryptedTokens(tokens),
              status: connection.status,
            },
          });
          return tokens.accessToken;
        } catch (error) {
          if (
            error instanceof OAuthRequestError &&
            [400, 401, 403].includes(error.status)
          ) {
            await tx.ownerPaymentConnection.update({
              where: { id: connectionId },
              data: { status: failureStatus },
            });
            return null;
          }
          throw error;
        }
      },
      { maxWait: 10000, timeout: 20000 },
    );
    if (!accessToken) throw this.connectionRequired();
    return accessToken;
  }

  async disconnect(userId: string): Promise<string> {
    const owner = await this.owner(userId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM owner_profiles WHERE id = ${owner.id}::uuid FOR UPDATE`;
      const connection = await tx.ownerPaymentConnection.findFirst({
        where: { ownerProfileId: owner.id, status: { in: ACTIVE_STATUSES } },
        select: { id: true },
      });
      if (!connection) {
        throw new NotFoundException('Nenhuma conta Mercado Pago conectada.');
      }
      await tx.ownerPaymentConnection.update({
        where: { id: connection.id },
        data: { status: OwnerPaymentConnectionStatus.DISCONNECTED },
      });
      return connection.id;
    });
  }

  private async reusableConnection(
    tx: Prisma.TransactionClient,
    ownerProfileId: string,
    sellerId: string,
  ) {
    const active = await tx.ownerPaymentConnection.findFirst({
      where: { ownerProfileId, status: { in: ACTIVE_STATUSES } },
    });
    if (active) return active;
    return tx.ownerPaymentConnection.findFirst({
      where: { ownerProfileId, sellerId },
    });
  }

  private async owner(userId: string) {
    const owner = await this.prisma.ownerProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!owner)
      throw new ForbiddenException(
        'Adicione o perfil de proprietário para conectar sua conta.',
      );
    return owner;
  }

  private async assertSession(
    client: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
  ): Promise<void> {
    const session = await client.authSession.findUnique({
      where: { id: sessionId },
      include: { user: { select: { status: true } } },
    });
    const now = new Date();
    if (
      !session ||
      session.userId !== userId ||
      session.revokedAt ||
      session.expiresAt <= now ||
      session.absoluteExpiresAt <= now ||
      session.user.status !== 'ACTIVE'
    ) {
      throw new UnauthorizedException('Sessão inválida ou expirada.');
    }
  }

  private encryptedTokens(tokens: Tokens) {
    return {
      source: OwnerPaymentConnectionSource.OAUTH,
      accessTokenEncrypted: this.cipher.encrypt(tokens.accessToken),
      refreshTokenEncrypted: this.cipher.encrypt(tokens.refreshToken),
      expiresAt: tokens.expiresAt,
      liveMode: tokens.liveMode,
      status: OwnerPaymentConnectionStatus.CONNECTED,
    };
  }

  private liveEnvironment(): boolean {
    return this.environment.get('MERCADO_PAGO_TEST_MODE') === 'false';
  }

  private usable(connection: {
    source: OwnerPaymentConnectionSource;
    expiresAt: Date;
    liveMode: boolean;
  }): boolean {
    if (connection.liveMode !== this.liveEnvironment()) return false;
    return (
      connection.source !== OwnerPaymentConnectionSource.TEST_CREDENTIAL ||
      (this.environment.get('MERCADO_PAGO_TEST_MODE') === 'true' &&
        connection.expiresAt.getTime() > Date.now())
    );
  }

  private redirectUri(): string {
    const uri = this.environment.getOrThrow('MERCADO_PAGO_OAUTH_REDIRECT_URI');
    const parsed = new URL(uri);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      parsed.search
    ) {
      throw new ServiceUnavailableException(
        'URL de conexão de pagamentos indisponível.',
      );
    }
    return uri;
  }

  private async exchange(parameters: Record<string, string>): Promise<Tokens> {
    const testMode = !this.liveEnvironment();
    const body = new URLSearchParams({
      client_id: this.environment.getOrThrow('MERCADO_PAGO_CLIENT_ID'),
      client_secret: this.environment.getOrThrow('MERCADO_PAGO_CLIENT_SECRET'),
      ...parameters,
      ...(testMode ? { test_token: 'true' } : {}),
    });
    let response: Response;
    try {
      response = await fetch('https://api.mercadopago.com/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      recordOAuthFailure(this.logger, {
        stage: 'provider_request',
        reason: 'request_failed',
      });
      throw new ServiceUnavailableException(
        'Mercado Pago indisponível. Tente novamente.',
      );
    }
    if (!response.ok) {
      const failure: unknown = await response.json().catch(() => null);
      const allowed = [
        'invalid_grant',
        'invalid_client',
        'unauthorized_client',
        'invalid_request',
        'invalid_scope',
        'unsupported_grant_type',
        'access_denied',
        'forbidden',
      ];
      const providerCode =
        record(failure) &&
        typeof failure.error === 'string' &&
        allowed.includes(failure.error)
          ? failure.error
          : 'unknown';
      recordOAuthFailure(this.logger, {
        stage: 'token_exchange',
        httpStatus: response.status,
        providerCode,
      });
      throw new OAuthRequestError(response.status);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      recordOAuthFailure(this.logger, {
        stage: 'token_response',
        reason: 'invalid_json',
      });
      throw new ServiceUnavailableException(
        'Resposta inválida do Mercado Pago.',
      );
    }
    const liveMode = record(data)
      ? typeof data.live_mode === 'boolean'
        ? data.live_mode
        : data.live_mode === undefined && typeof data.access_token === 'string'
          ? environmentFromTokenPrefix(data.access_token, testMode)
          : undefined
      : undefined;
    if (
      !record(data) ||
      typeof data.access_token !== 'string' ||
      !data.access_token ||
      typeof data.refresh_token !== 'string' ||
      !data.refresh_token ||
      typeof data.expires_in !== 'number' ||
      !Number.isSafeInteger(data.expires_in) ||
      data.expires_in <= 0 ||
      data.expires_in > 366 * 86400 ||
      !(
        (typeof data.user_id === 'number' &&
          Number.isSafeInteger(data.user_id) &&
          data.user_id > 0) ||
        (typeof data.user_id === 'string' && /^[1-9]\d*$/.test(data.user_id))
      ) ||
      liveMode === undefined ||
      liveMode === testMode
    ) {
      const payload = record(data) ? data : {};
      recordOAuthFailure(this.logger, {
        stage: 'token_response',
        accessTokenPresent:
          typeof payload.access_token === 'string' &&
          Boolean(payload.access_token),
        refreshTokenPresent:
          typeof payload.refresh_token === 'string' &&
          Boolean(payload.refresh_token),
        expiresInValid:
          typeof payload.expires_in === 'number' &&
          Number.isSafeInteger(payload.expires_in) &&
          payload.expires_in > 0 &&
          payload.expires_in <= 366 * 86400,
        liveModePresent: typeof payload.live_mode === 'boolean',
        liveMode: payload.live_mode === true,
        testMode,
      });
      throw new ServiceUnavailableException(
        'Resposta de autorização incompatível com o ambiente de pagamento.',
      );
    }
    const scopes = typeof data.scope === 'string' ? data.scope.split(' ') : [];
    if (!scopes.includes('write') || !scopes.includes('offline_access')) {
      recordOAuthFailure(this.logger, {
        stage: 'token_scope',
        write: scopes.includes('write'),
        offlineAccess: scopes.includes('offline_access'),
      });
      throw new ServiceUnavailableException(
        'Autorize escrita e acesso offline para receber pagamentos.',
      );
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      sellerId: String(data.user_id),
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
      liveMode,
    };
  }

  private connectionRequired() {
    return new ConflictException(
      'O proprietário precisa conectar sua conta Mercado Pago para receber reservas.',
    );
  }
}
