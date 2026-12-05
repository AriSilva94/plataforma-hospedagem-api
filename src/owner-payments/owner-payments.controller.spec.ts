import { Logger, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnerPaymentsController } from './owner-payments.controller';
import { OwnerPaymentsService } from './owner-payments.service';
import { TokenService } from '../auth/token.service';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

describe('OwnerPaymentsController', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  const connections = { completeAuthorization: jest.fn() };
  const tokens = { authenticateSession: jest.fn() };
  const response = { redirect: jest.fn(), setHeader: jest.fn() };
  const request = {
    cookies: { access_token: 'local-token' },
  } as unknown as Request;
  const controller = new OwnerPaymentsController(
    connections as unknown as OwnerPaymentsService,
    tokens as unknown as TokenService,
    {
      getOrThrow: () => 'https://cliquequarto.example',
    } as unknown as EnvironmentService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    tokens.authenticateSession.mockResolvedValue({
      id: 'user',
      sessionId: 'session',
    });
  });

  afterAll(() => jest.restoreAllMocks());

  it('redirects a successful authorization without exposing its code', async () => {
    await controller.callback(
      request,
      response as unknown as Response,
      'state',
      'private-code',
      undefined,
    );
    expect(connections.completeAuthorization).toHaveBeenCalledWith(
      'user',
      'session',
      'state',
      'private-code',
    );
    expect(response.redirect).toHaveBeenCalledWith(
      'https://cliquequarto.example/meus-imoveis/recebimentos?connection=connected',
    );
    expect(response.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-store',
    );
  });

  it('returns a generic failure for an expired local session', async () => {
    tokens.authenticateSession.mockRejectedValue(
      new UnauthorizedException('expired'),
    );
    await controller.callback(
      request,
      response as unknown as Response,
      'state',
      'private-code',
      undefined,
    );
    expect(connections.completeAuthorization).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'local_session', httpStatus: 401 }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-code');
    expect(response.redirect).toHaveBeenCalledWith(
      'https://cliquequarto.example/meus-imoveis/recebimentos?connection=failed',
    );
  });

  it('does not exchange a code when the seller denies authorization', async () => {
    await controller.callback(
      request,
      response as unknown as Response,
      'state',
      'private-code',
      'access_denied',
    );
    expect(connections.completeAuthorization).not.toHaveBeenCalled();
    expect(tokens.authenticateSession).not.toHaveBeenCalled();
    expect(response.redirect).toHaveBeenCalledWith(
      'https://cliquequarto.example/meus-imoveis/recebimentos?connection=failed',
    );
  });
});
