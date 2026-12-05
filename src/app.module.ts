import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import Redis from 'ioredis';
import { AdminModule } from './admin/admin.module';
import { AuthModule } from './auth/auth.module';
import { AvailabilityModule } from './availability/availability.module';
import { AppController } from './app.controller';
import { FavoritesModule } from './favorites/favorites.module';
import { LocationsModule } from './locations/locations.module';
import { PrismaModule } from './infrastructure/prisma/prisma.module';
import { EnvironmentModule } from './infrastructure/environment/environment.module';
import { EnvironmentService } from './infrastructure/environment/environment.service';
import { REDIS_CLIENT, RedisModule } from './infrastructure/redis/redis.module';
import { ClientIpThrottlerGuard } from './infrastructure/throttling/client-ip-throttler.guard';
import { RedisThrottlerStorage } from './infrastructure/redis/redis-throttler.storage';
import { PropertiesModule } from './properties/properties.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PaymentsModule } from './payments/payments.module';
import { ReservationsModule } from './reservations/reservations.module';
import { RoomsModule } from './rooms/rooms.module';
import { UsersModule } from './users/users.module';
import { OwnerPaymentsModule } from './owner-payments/owner-payments.module';

@Module({
  imports: [
    EnvironmentModule,
    PrismaModule,
    RedisModule,
    ThrottlerModule.forRootAsync({
      inject: [REDIS_CLIENT, EnvironmentService],
      useFactory: (redis: Redis, environmentService: EnvironmentService) => ({
        throttlers: [
          {
            ttl: Number(environmentService.get('THROTTLE_TTL_MS') ?? 60000),
            limit: Number(environmentService.get('THROTTLE_LIMIT') ?? 100),
          },
        ],
        errorMessage:
          'Muitas requisições. Aguarde um minuto e tente novamente.',
        storage: new RedisThrottlerStorage(
          redis,
          environmentService.get('THROTTLE_KEY_PREFIX') ?? 'throttle',
        ),
      }),
    }),
    AuthModule,
    UsersModule,
    PropertiesModule,
    RoomsModule,
    AvailabilityModule,
    AdminModule,
    FavoritesModule,
    LocationsModule,
    ReservationsModule,
    NotificationsModule,
    PaymentsModule,
    OwnerPaymentsModule,
  ],
  controllers: [AppController],
  providers: [{ provide: APP_GUARD, useClass: ClientIpThrottlerGuard }],
})
export class AppModule {}
