import { Injectable } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

const PIX_QR_EXPIRATION_SECONDS = 900;
const REQUEST_TIMEOUT_MS = 10000;
const MIN_WEBHOOK_TOKEN_LENGTH = 32;

export const AsaasPaymentStatus = {
  RECEIVED: 'RECEIVED',
  CONFIRMED: 'CONFIRMED',
  REFUNDED: 'REFUNDED',
  REFUND_REQUESTED: 'REFUND_REQUESTED',
  REFUND_IN_PROGRESS: 'REFUND_IN_PROGRESS',
  PENDING: 'PENDING',
} as const;

export class AsaasRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AsaasRequestError';
  }
}

export interface StaticPixQr {
  id: string;
  payload: string;
  encodedImage: string;
}

export interface AsaasPayment {
  id: string;
  value: number;
  status: string;
  pixQrCodeId: string | null;
}

interface AsaasErrorBody {
  errors?: { description?: string }[];
}

@Injectable()
export class AsaasClient {
  constructor(private readonly environmentService: EnvironmentService) {}

  async createStaticPixQr(input: {
    reservationId: string;
    amountCents: number;
    description: string;
  }): Promise<StaticPixQr> {
    const response = await this.requestJson<StaticPixQr>(
      'POST',
      '/v3/pix/qrCodes/static',
      {
        addressKey: this.environmentService.getOrThrow('ASAAS_PIX_ADDRESS_KEY'),
        description: input.description,
        value: input.amountCents / 100,
        expirationSeconds: PIX_QR_EXPIRATION_SECONDS,
        allowsMultiplePayments: false,
        externalReference: input.reservationId,
        format: 'ALL',
      },
    );
    return {
      id: response.id,
      encodedImage: response.encodedImage,
      payload: response.payload,
    };
  }

  async deleteStaticPixQr(id: string): Promise<void> {
    await this.request(
      'DELETE',
      `/v3/pix/qrCodes/static/${encodeURIComponent(id)}`,
    );
  }

  async getPayment(id: string): Promise<AsaasPayment> {
    const response = await this.requestJson<
      Omit<AsaasPayment, 'pixQrCodeId'> & { pixQrCodeId?: string | null }
    >('GET', `/v3/payments/${encodeURIComponent(id)}`);
    return {
      id: response.id,
      value: response.value,
      status: response.status,
      pixQrCodeId: response.pixQrCodeId ?? null,
    };
  }

  async refundPayment(id: string): Promise<void> {
    await this.request('POST', `/v3/payments/${encodeURIComponent(id)}/refund`);
  }

  isValidWebhookToken(token: string | undefined): boolean {
    const expected = this.environmentService.get('ASAAS_WEBHOOK_TOKEN');
    if (
      !expected ||
      expected.length < MIN_WEBHOOK_TOKEN_LENGTH ||
      token === undefined
    ) {
      return false;
    }
    const received = Buffer.from(token);
    const expectedBuffer = Buffer.from(expected);
    return (
      received.length === expectedBuffer.length &&
      timingSafeEqual(received, expectedBuffer)
    );
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.request(method, path, body);
    return (await response.json()) as T;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const baseUrl = this.environmentService.getOrThrow('ASAAS_API_URL');
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        access_token: this.environmentService.getOrThrow('ASAAS_API_KEY'),
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new AsaasRequestError(
        response.status,
        await this.errorMessage(method, path, response),
      );
    }
    return response;
  }

  private async errorMessage(
    method: string,
    path: string,
    response: Response,
  ): Promise<string> {
    let description: string | undefined;
    try {
      const body = (await response.json()) as AsaasErrorBody;
      description = body.errors?.[0]?.description;
    } catch {
      description = undefined;
    }
    const base = `Asaas ${method} ${path} falhou com status ${response.status}`;
    return description ? `${base}: ${description}` : base;
  }
}
