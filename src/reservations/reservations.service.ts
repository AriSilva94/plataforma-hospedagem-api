import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  DAY_IN_MS,
  isValidIsoDate,
  toDbDate,
  todayInSaoPaulo,
} from '../availability/availability-rules';
import {
  GenderIdentity,
  NotificationType,
  PaymentResource,
  Prisma,
  ReservationActor,
  ReservationStatus,
} from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { PixOrder } from '../payments/mercado-pago.client';
import { ReservationPaymentsService } from '../payments/reservation-payments.service';
import { OwnerPaymentsService } from '../owner-payments/owner-payments.service';
import { NotificationsService } from '../notifications/notifications.service';
import { listedRoomWhere } from '../properties/public-listing';
import {
  hasListingPersonalData,
  listingPersonalDataSelect,
} from '../users/personal-data';
import { CreateReservationDto } from './dto/create-reservation.dto';
import {
  ReservationRow,
  ownerReservationSelect,
  reservationSelect,
  toOwnerReservationResponse,
  toReservationResponse,
} from './reservation-response';
import {
  HOLDING_STATUSES,
  RESERVED_STATUSES,
  MAX_EXPIRED_HOLDS_PER_DAY,
  StayRejection,
  canGuestCancel,
  canOwnerCancel,
  holdExpiresAt,
  holdReleaseCutoff,
  nightsBetween,
  stayRejection,
} from './reservation-rules';

type Client = Prisma.TransactionClient;

const PAYMENT_ACCOUNT_DISCONNECTED_REASON =
  'O proprietário desconectou a conta de recebimento.';
type Guest = {
  id: string;
  genderIdentity: GenderIdentity | null;
  email: string;
  firstName: string;
};

const MAX_INT = 2147483647;
const MAINTENANCE_BATCH_SIZE = 100;
const RESERVATION_LIST_LIMIT = 200;

const toIsoDate = (value: Date): string => value.toISOString().slice(0, 10);

const stayRejectionErrors: Record<StayRejection, () => HttpException> = {
  INVALID_PERIOD: () =>
    new BadRequestException('A data de saída deve ser depois da entrada.'),
  OUTSIDE_WINDOW: () =>
    new BadRequestException('Datas fora do período permitido.'),
  BLOCKED: () =>
    new ConflictException('Há dias indisponíveis no período escolhido.'),
  OCCUPIED: () => new ConflictException('Essas datas já estão reservadas.'),
};

const notCancellable = () =>
  new ConflictException('Esta reserva não pode mais ser cancelada.');

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const isReservationOverlapError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('reservations_no_overlap');

@Injectable()
export class ReservationsService {
  private readonly logger = new Logger(ReservationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaService: MediaService,
    private readonly mercadoPago: ReservationPaymentsService,
    private readonly notifications: NotificationsService,
    private readonly ownerPayments: OwnerPaymentsService,
  ) {}

  async runMaintenance(now: Date = new Date()) {
    const expired = await this.expireHolds(now);
    const today = toDbDate(todayInSaoPaulo(now));
    const checkedIn = await this.advance(
      ReservationStatus.CONFIRMED,
      ReservationStatus.CHECKED_IN,
      { checkIn: { lte: today } },
      { checkedInAt: now },
    );
    const checkedOut = await this.advance(
      ReservationStatus.CHECKED_IN,
      ReservationStatus.CHECKED_OUT,
      { checkOut: { lte: today } },
      { checkedOutAt: now },
    );
    return { expired, checkedIn, checkedOut };
  }

  private async advance(
    from: ReservationStatus,
    to: ReservationStatus,
    when: Prisma.ReservationWhereInput,
    data: Prisma.ReservationUpdateManyMutationInput,
  ): Promise<number> {
    const { count } = await this.prisma.reservation.updateMany({
      where: { status: from, ...when },
      data: { status: to, ...data },
    });
    return count;
  }

  private async expireHolds(now: Date): Promise<number> {
    const due = await this.prisma.reservation.findMany({
      where: {
        status: ReservationStatus.AWAITING_PAYMENT,
        holdExpiresAt: {
          lte: holdReleaseCutoff(now),
        },
      },
      orderBy: { holdExpiresAt: 'asc' },
      take: MAINTENANCE_BATCH_SIZE,
      select: {
        id: true,
        paymentOrderId: true,
        guestProfile: { select: { userId: true } },
      },
    });
    let expired = 0;
    for (const reservation of due) {
      try {
        if (await this.expire(reservation, now)) {
          expired += 1;
        }
      } catch (error) {
        this.logger.error(
          `Falha ao expirar a reserva ${reservation.id}: ${errorMessage(error)}`,
        );
      }
    }
    return expired;
  }

  private async expire(
    reservation: {
      id: string;
      paymentOrderId: string | null;
      guestProfile: { userId: string };
    },
    now: Date,
  ): Promise<boolean> {
    if (reservation.paymentOrderId) {
      await this.cancelOrderQuietly(reservation.id, reservation.paymentOrderId);
    }
    const notificationIds = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.reservation.updateMany({
        where: {
          id: reservation.id,
          status: ReservationStatus.AWAITING_PAYMENT,
        },
        data: { status: ReservationStatus.EXPIRED, expiredAt: now },
      });
      if (count !== 1) {
        return null;
      }
      return this.notifications.notify(tx, [
        {
          userId: reservation.guestProfile.userId,
          type: NotificationType.RESERVATION_EXPIRED,
          reservationId: reservation.id,
        },
      ]);
    });
    if (!notificationIds) {
      return false;
    }
    try {
      await this.notifications.dispatch(notificationIds);
    } catch (error) {
      this.logger.error(
        `Falha ao enfileirar a notificação da reserva ${reservation.id}: ${errorMessage(error)}`,
      );
    }
    return true;
  }

  async create(userId: string, dto: CreateReservationDto) {
    if (!isValidIsoDate(dto.checkIn) || !isValidIsoDate(dto.checkOut)) {
      throw new BadRequestException('Data inválida.');
    }
    const guest = await this.assertGuestCanReserve(userId);

    let reservation: {
      id: string;
      totalCents: number;
      roomTitle: string;
      connectionId: string;
    };
    try {
      reservation = await this.prisma.$transaction((transaction) =>
        this.hold(transaction, userId, guest, dto),
      );
    } catch (error) {
      if (isReservationOverlapError(error)) {
        throw new ConflictException('Essas datas acabaram de ser reservadas.');
      }
      throw error;
    }

    let order: PixOrder | undefined;
    let row: ReservationRow;
    try {
      order = await this.mercadoPago.createPix(
        {
          reservationId: reservation.id,
          amountCents: reservation.totalCents,
          description: `Reserva ${reservation.roomTitle} ${dto.checkIn} a ${dto.checkOut}`,
          payerEmail: guest.email,
          payerFirstName: guest.firstName,
        },
        reservation.connectionId,
      );
      row = await this.prisma.reservation.update({
        where: { id: reservation.id },
        data: {
          paymentOrderId: order.id,
          pixPayload: order.qrCode,
          pixEncodedImage: order.qrCodeBase64,
        },
        select: reservationSelect,
      });
    } catch (error) {
      this.logger.error(
        `Falha ao gerar o PIX da reserva ${reservation.id}: ${errorMessage(error)}`,
      );
      if (order) {
        await this.cancelOrderQuietly(reservation.id, order.id);
      }
      await this.prisma.reservation.update({
        where: { id: reservation.id },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledBy: ReservationActor.SYSTEM,
          cancelledAt: new Date(),
          cancelReason: 'Falha ao gerar o pagamento.',
        },
      });
      throw new BadGatewayException(
        'Não foi possível gerar o pagamento. Tente novamente.',
      );
    }
    return toReservationResponse(this.mediaService, row, userId);
  }

  private async cancelOrderQuietly(reservationId: string, orderId: string) {
    try {
      await this.mercadoPago.cancelOrder(orderId, reservationId);
    } catch (error) {
      this.logger.error(
        `Falha ao cancelar o PIX da reserva ${reservationId}: ${errorMessage(error)}`,
      );
    }
  }

  async list(userId: string) {
    const rows = await this.prisma.reservation.findMany({
      where: { guestProfile: { userId } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RESERVATION_LIST_LIMIT,
      select: reservationSelect,
    });
    return {
      items: rows.map((row) =>
        toReservationResponse(this.mediaService, row, userId),
      ),
    };
  }

  async get(userId: string, id: string) {
    const row = await this.prisma.reservation.findFirst({
      where: {
        id,
        OR: [
          { guestProfile: { userId } },
          { room: { property: { ownerProfile: { userId } } } },
        ],
      },
      select: reservationSelect,
    });
    if (!row) {
      throw new NotFoundException('Reserva não encontrada.');
    }
    return toReservationResponse(this.mediaService, row, userId);
  }

  async listForOwner(userId: string, status?: ReservationStatus) {
    const rows = await this.prisma.reservation.findMany({
      where: { room: { property: { ownerProfile: { userId } } }, status },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RESERVATION_LIST_LIMIT,
      select: ownerReservationSelect,
    });
    return {
      items: rows.map((row) =>
        toOwnerReservationResponse(this.mediaService, row),
      ),
    };
  }

  async cancelAsGuest(userId: string, id: string, reason?: string) {
    const reservation = await this.prisma.reservation.findFirst({
      where: { id, guestProfile: { userId } },
      select: {
        status: true,
        paymentOrderId: true,
        room: {
          select: {
            property: {
              select: { ownerProfile: { select: { userId: true } } },
            },
          },
        },
      },
    });
    if (!reservation) {
      throw new NotFoundException('Reserva não encontrada.');
    }
    if (!canGuestCancel(reservation.status)) {
      throw notCancellable();
    }
    const awaitingPayment =
      reservation.status === ReservationStatus.AWAITING_PAYMENT;
    if (awaitingPayment && reservation.paymentOrderId) {
      await this.cancelOrderQuietly(id, reservation.paymentOrderId);
    }
    await this.cancel({
      id,
      expectedStatus: reservation.status,
      cancelledBy: ReservationActor.GUEST,
      reason,
      notifyUserId: awaitingPayment
        ? undefined
        : reservation.room.property.ownerProfile.userId,
    });
    return this.get(userId, id);
  }

  async cancelAsOwner(userId: string, id: string, reason: string) {
    const reservation = await this.prisma.reservation.findFirst({
      where: { id, room: { property: { ownerProfile: { userId } } } },
      select: { status: true, guestProfile: { select: { userId: true } } },
    });
    if (!reservation) {
      throw new NotFoundException('Reserva não encontrada.');
    }
    if (!canOwnerCancel(reservation.status)) {
      throw notCancellable();
    }
    await this.cancel({
      id,
      expectedStatus: reservation.status,
      cancelledBy: ReservationActor.OWNER,
      reason,
      notifyUserId: reservation.guestProfile.userId,
    });
    return this.get(userId, id);
  }

  async disconnectPaymentAccount(userId: string): Promise<void> {
    const connectionId = await this.ownerPayments.disconnect(userId);
    const pending = await this.prisma.reservation.findMany({
      where: {
        paymentConnectionId: connectionId,
        status: ReservationStatus.AWAITING_PAYMENT,
      },
      select: {
        id: true,
        paymentOrderId: true,
        guestProfile: { select: { userId: true } },
      },
    });
    for (const reservation of pending) {
      try {
        if (reservation.paymentOrderId) {
          await this.cancelOrderQuietly(
            reservation.id,
            reservation.paymentOrderId,
          );
        }
        await this.cancel({
          id: reservation.id,
          expectedStatus: ReservationStatus.AWAITING_PAYMENT,
          cancelledBy: ReservationActor.OWNER,
          reason: PAYMENT_ACCOUNT_DISCONNECTED_REASON,
          notifyUserId: reservation.guestProfile.userId,
        });
      } catch (error) {
        this.logger.error(
          `Falha ao cancelar a reserva ${reservation.id} após desconectar a conta de recebimento: ${errorMessage(error)}`,
        );
      }
    }
  }

  private async cancel(input: {
    id: string;
    expectedStatus: ReservationStatus;
    cancelledBy: ReservationActor;
    reason?: string;
    notifyUserId?: string;
  }) {
    const notificationIds = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.reservation.updateMany({
        where: { id: input.id, status: input.expectedStatus },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledBy: input.cancelledBy,
          cancelledAt: new Date(),
          cancelReason: input.reason || null,
        },
      });
      if (count !== 1) {
        return null;
      }
      return input.notifyUserId
        ? this.notifications.notify(tx, [
            {
              userId: input.notifyUserId,
              type: NotificationType.RESERVATION_CANCELLED,
              reservationId: input.id,
            },
          ])
        : [];
    });
    if (!notificationIds) {
      throw notCancellable();
    }
    try {
      await this.notifications.dispatch(notificationIds);
    } catch (error) {
      this.logger.error(
        `Falha ao enfileirar a notificação da reserva ${input.id}: ${errorMessage(error)}`,
      );
    }
  }

  occupiedNights(
    roomId: string,
    from: string,
    to: string,
    client: Client = this.prisma,
  ): Promise<Set<string>> {
    return this.nightsWithStatus(client, roomId, from, to, HOLDING_STATUSES);
  }

  reservedNights(
    roomId: string,
    from: string,
    to: string,
    client: Client = this.prisma,
  ): Promise<Set<string>> {
    return this.nightsWithStatus(client, roomId, from, to, RESERVED_STATUSES);
  }

  heldNights(
    roomId: string,
    from: string,
    to: string,
    client: Client = this.prisma,
  ): Promise<Set<string>> {
    return this.nightsWithStatus(client, roomId, from, to, [
      ReservationStatus.AWAITING_PAYMENT,
    ]);
  }

  private async nightsWithStatus(
    client: Client,
    roomId: string,
    from: string,
    to: string,
    statuses: ReservationStatus[],
  ): Promise<Set<string>> {
    const reservations = await client.reservation.findMany({
      where: {
        roomId,
        status: { in: statuses },
        checkIn: { lt: toDbDate(to) },
        checkOut: { gt: toDbDate(from) },
      },
      select: { checkIn: true, checkOut: true },
    });
    return new Set(
      reservations
        .flatMap(({ checkIn, checkOut }) =>
          nightsBetween(toIsoDate(checkIn), toIsoDate(checkOut)),
        )
        .filter((night) => night >= from && night < to),
    );
  }

  private async assertGuestCanReserve(userId: string): Promise<Guest> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        email: true,
        name: true,
        emailVerifiedAt: true,
        guestProfile: { select: { id: true, genderIdentity: true } },
        ...listingPersonalDataSelect,
      },
    });
    if (!user.guestProfile) {
      throw new ForbiddenException(
        'Adicione o perfil de hóspede para reservar.',
      );
    }
    if (!user.emailVerifiedAt) {
      throw new ForbiddenException('Confirme seu e-mail para reservar.');
    }
    if (!hasListingPersonalData(user)) {
      throw new ForbiddenException(
        'Preencha telefone, data de nascimento, cidade e estado no seu perfil para reservar.',
      );
    }
    return {
      ...user.guestProfile,
      email: user.email,
      firstName: user.name.trim().split(/\s+/)[0],
    };
  }

  private async hold(
    transaction: Client,
    userId: string,
    guest: Guest,
    dto: CreateReservationDto,
  ) {
    await transaction.$queryRaw`
      SELECT id FROM guest_profiles WHERE id = ${guest.id}::uuid FOR UPDATE`;
    await transaction.$queryRaw`
      SELECT id FROM rooms WHERE id = ${dto.roomId}::uuid FOR UPDATE`;

    const room = await transaction.room.findFirst({
      where: { id: dto.roomId, ...listedRoomWhere },
      select: {
        title: true,
        priceCents: true,
        capacity: true,
        acceptedAudiences: true,
        blockedWeekdays: true,
        blockedDates: {
          where: {
            date: { gte: toDbDate(dto.checkIn), lte: toDbDate(dto.checkOut) },
          },
          select: { date: true },
        },
        property: { select: { ownerProfile: { select: { userId: true } } } },
      },
    });
    if (!room) {
      throw new NotFoundException('Quarto não encontrado.');
    }
    if (room.property.ownerProfile.userId === userId) {
      throw new ForbiddenException(
        'Você não pode reservar um quarto do seu próprio imóvel.',
      );
    }
    const connection = await this.ownerPayments.getConnectionForOwner(
      room.property.ownerProfile.userId,
      transaction,
    );
    if (!guest.genderIdentity) {
      throw new ForbiddenException(
        'Informe seu público no perfil de hóspede para reservar.',
      );
    }
    if (!room.acceptedAudiences.includes(guest.genderIdentity)) {
      throw new ForbiddenException(
        'Este quarto não aceita o público do seu perfil.',
      );
    }
    if (dto.guests > room.capacity) {
      throw new BadRequestException(
        `Este quarto comporta no máximo ${room.capacity} hóspede(s).`,
      );
    }

    const rejection = stayRejection({
      checkIn: dto.checkIn,
      checkOut: dto.checkOut,
      today: todayInSaoPaulo(),
      availability: {
        blockedWeekdays: room.blockedWeekdays,
        blockedDates: room.blockedDates.map(({ date }) => toIsoDate(date)),
      },
      occupiedNights: await this.occupiedNights(
        dto.roomId,
        dto.checkIn,
        dto.checkOut,
        transaction,
      ),
    });
    if (rejection) {
      throw stayRejectionErrors[rejection]();
    }

    const pendingHolds = await transaction.reservation.count({
      where: {
        guestProfileId: guest.id,
        status: ReservationStatus.AWAITING_PAYMENT,
      },
    });
    if (pendingHolds > 0) {
      throw new ConflictException(
        'Você já tem uma reserva aguardando pagamento. Pague ou cancele antes de fazer outra.',
      );
    }
    const now = new Date();
    const recentExpired = await transaction.reservation.count({
      where: {
        guestProfileId: guest.id,
        status: ReservationStatus.EXPIRED,
        createdAt: { gte: new Date(now.getTime() - DAY_IN_MS) },
      },
    });
    if (recentExpired >= MAX_EXPIRED_HOLDS_PER_DAY) {
      throw new HttpException(
        'Muitas reservas expiradas nas últimas 24 horas. Tente novamente mais tarde.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const nights = nightsBetween(dto.checkIn, dto.checkOut).length;
    const totalCents = room.priceCents * nights;
    if (totalCents > MAX_INT) {
      throw new BadRequestException('Valor da reserva acima do permitido.');
    }

    const created = await transaction.reservation.create({
      data: {
        roomId: dto.roomId,
        guestProfileId: guest.id,
        status: ReservationStatus.AWAITING_PAYMENT,
        checkIn: toDbDate(dto.checkIn),
        checkOut: toDbDate(dto.checkOut),
        guests: dto.guests,
        nightlyPriceCents: room.priceCents,
        totalCents,
        holdExpiresAt: holdExpiresAt(now),
        paymentResource: PaymentResource.PAYMENT,
        paymentConnectionId: connection.id,
      },
      select: { id: true },
    });
    return {
      id: created.id,
      totalCents,
      roomTitle: room.title,
      connectionId: connection.id,
    };
  }
}
