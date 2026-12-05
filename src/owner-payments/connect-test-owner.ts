import 'reflect-metadata';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { OwnerPaymentsService } from './owner-payments.service';
import { PaymentTokenCipher } from './payment-token-cipher';

async function main(): Promise<void> {
  const environment = new EnvironmentService();
  const userId = environment.getOrThrow('MERCADO_PAGO_TEST_OWNER_USER_ID');
  const sellerId = environment.getOrThrow('MERCADO_PAGO_TEST_SELLER_ID');
  const token = environment.getOrThrow('MERCADO_PAGO_TEST_SELLER_ACCESS_TOKEN');
  const prisma = new PrismaService(environment);
  try {
    await new OwnerPaymentsService(
      prisma,
      environment,
      new PaymentTokenCipher(environment),
    ).bindTestCredential(userId, sellerId, token);
    process.stdout.write(
      'Vendedor de teste vinculado por 24 horas. OAuth não foi validado.\n',
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch(() => {
  process.stderr.write(
    'Vínculo não realizado. Confira modo de teste, usuário proprietário ativo, identidade do vendedor, credencial, banco e conexão com o Mercado Pago. Nenhuma credencial foi exibida.\n',
  );
  process.exitCode = 1;
});
