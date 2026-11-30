import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../users/current-user.decorator';
import { OwnerCancelReservationDto } from './dto/cancel-reservation.dto';
import { ListOwnerReservationsDto } from './dto/list-owner-reservations.dto';
import { ReservationsService } from './reservations.service';

type User = AuthenticatedRequest['user'];

@Controller('owner/reservations')
@UseGuards(JwtAuthGuard)
export class OwnerReservationsController {
  constructor(private readonly reservationsService: ReservationsService) {}

  @Get()
  list(@CurrentUser() user: User, @Query() query: ListOwnerReservationsDto) {
    return this.reservationsService.listForOwner(user.id, query.status);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OwnerCancelReservationDto,
  ) {
    return this.reservationsService.cancelAsOwner(user.id, id, dto.reason);
  }
}
