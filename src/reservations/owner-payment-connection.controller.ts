import {
  Controller,
  Delete,
  Header,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../users/current-user.decorator';
import { ReservationsService } from './reservations.service';

@Controller('owner/payment-connection')
@UseGuards(JwtAuthGuard)
export class OwnerPaymentConnectionController {
  constructor(private readonly reservationsService: ReservationsService) {}

  @Delete()
  @Header('Cache-Control', 'no-store')
  @HttpCode(HttpStatus.NO_CONTENT)
  disconnect(@CurrentUser() user: AuthenticatedRequest['user']) {
    return this.reservationsService.disconnectPaymentAccount(user.id);
  }
}
