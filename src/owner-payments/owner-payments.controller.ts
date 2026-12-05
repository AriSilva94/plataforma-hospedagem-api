import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  JwtAuthGuard,
  type AuthenticatedRequest,
} from '../auth/jwt-auth.guard';
import { TokenService } from '../auth/token.service';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { OwnerPaymentsService } from './owner-payments.service';
import { recordOAuthFailure } from './oauth-diagnostics';

const accessTokenFrom = (request: Request): string => {
  const cookies: unknown = request.cookies;
  return typeof cookies === 'object' &&
    cookies !== null &&
    'access_token' in cookies &&
    typeof cookies.access_token === 'string'
    ? cookies.access_token
    : '';
};

@Controller('owner/payment-connection')
export class OwnerPaymentsController {
  private readonly logger = new Logger(OwnerPaymentsController.name);
  constructor(
    private readonly connections: OwnerPaymentsService,
    private readonly tokens: TokenService,
    private readonly environment: EnvironmentService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(JwtAuthGuard)
  status(@Req() request: AuthenticatedRequest) {
    return this.connections.getStatus(request.user.id);
  }

  @Post('authorize')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async authorize(@Req() request: AuthenticatedRequest) {
    const user = await this.tokens.authenticateSession(
      accessTokenFrom(request),
    );
    return this.connections.authorize(user.id, user.sessionId);
  }

  @Get('callback')
  async callback(
    @Req() request: Request,
    @Res() response: Response,
    @Query('state') state: unknown,
    @Query('code') code: unknown,
    @Query('error') error: unknown,
  ) {
    let result = 'failed';
    let stage = 'local_session';
    if (!error && typeof state === 'string' && typeof code === 'string') {
      try {
        const user = await this.tokens.authenticateSession(
          accessTokenFrom(request),
        );
        stage = 'authorization';
        await this.connections.completeAuthorization(
          user.id,
          user.sessionId,
          state,
          code,
        );
        result = 'connected';
      } catch (failure) {
        recordOAuthFailure(this.logger, {
          stage,
          httpStatus:
            failure instanceof HttpException ? failure.getStatus() : 500,
        });
      }
    } else {
      recordOAuthFailure(this.logger, {
        stage: 'provider_callback',
        reason: error ? 'authorization_denied' : 'missing_parameters',
      });
    }
    const destination = new URL(
      '/meus-imoveis/recebimentos',
      this.environment.getOrThrow('FRONTEND_URL'),
    );
    destination.searchParams.set('connection', result);
    response.setHeader('Cache-Control', 'no-store');
    return response.redirect(destination.toString());
  }
}
