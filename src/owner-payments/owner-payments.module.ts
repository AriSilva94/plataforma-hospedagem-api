import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OwnerPaymentsController } from './owner-payments.controller';
import { OwnerPaymentsService } from './owner-payments.service';
import { PaymentTokenCipher } from './payment-token-cipher';

@Module({
  imports: [AuthModule],
  controllers: [OwnerPaymentsController],
  providers: [OwnerPaymentsService, PaymentTokenCipher],
  exports: [OwnerPaymentsService],
})
export class OwnerPaymentsModule {}
