import { ReservationPaymentsService } from './reservation-payments.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { OwnerPaymentsService } from '../owner-payments/owner-payments.service';
import { MercadoPagoClient } from './mercado-pago.client';
import { MercadoPagoPaymentsClient } from './mercado-pago-payments.client';
import { EnvironmentService } from '../infrastructure/environment/environment.service';

describe('ReservationPaymentsService', () => {
  const connection = {
    id: 'connection-a',
    sellerId: '42',
    status: 'CONNECTED',
  };
  const reservation = {
    id: 'reservation-a',
    paymentResource: 'PAYMENT',
    paymentConnectionId: connection.id,
    paymentConnection: connection,
    paymentOrderId: '123',
  };
  const payment = {
    id: '123',
    collectorId: '42',
    currency: 'BRL',
    externalReference: reservation.id,
    amountCents: 15000,
    status: 'approved',
    statusDetail: 'accredited',
    applicationId: 'app-a',
  };
  const prisma = {
    reservation: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
    ownerPaymentConnection: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
  };
  const owners = { getAccessToken: jest.fn() };
  const legacy = {
    getOrder: jest.fn(),
    cancelOrder: jest.fn(),
    refundOrder: jest.fn(),
  };
  const payments = {
    getPayment: jest.fn(),
    refundPayment: jest.fn(),
    cancelPayment: jest.fn(),
    createPix: jest.fn(),
  };
  const environment = { get: jest.fn<string | undefined, [string]>() };
  let service: ReservationPaymentsService;
  beforeEach(() => {
    jest.clearAllMocks();
    environment.get.mockImplementation((name) =>
      name === 'MERCADO_PAGO_TEST_SELLER_APPLICATION_ID' ? 'test-app' : 'app-a',
    );
    prisma.reservation.findUnique.mockResolvedValue(reservation);
    prisma.reservation.findUniqueOrThrow.mockResolvedValue(reservation);
    owners.getAccessToken.mockResolvedValue('seller-token');
    payments.getPayment.mockResolvedValue(payment);
    service = new ReservationPaymentsService(
      prisma as unknown as PrismaService,
      owners as unknown as OwnerPaymentsService,
      legacy as unknown as MercadoPagoClient,
      payments as unknown as MercadoPagoPaymentsClient,
      environment as unknown as EnvironmentService,
    );
  });
  it('reads with the persisted seller token and normalizes a verified approval', async () => {
    expect(await service.getOrder('123', 'PAYMENT', '42')).toMatchObject({
      id: '123',
      status: 'processed',
      totalPaidAmount: '150.00',
    });
    expect(payments.getPayment).toHaveBeenCalledWith('123', 'seller-token');
    expect(legacy.getOrder).not.toHaveBeenCalled();
  });
  it.each([
    { collectorId: '99' },
    { externalReference: 'another-reservation' },
    { currency: 'USD' },
    { applicationId: 'other-app' },
  ])(
    'rejects a payment outside the persisted reservation context: %p',
    async (changed) => {
      payments.getPayment.mockResolvedValue({ ...payment, ...changed });
      await expect(service.getOrder('123', 'PAYMENT', '42')).rejects.toThrow();
    },
  );
  it('rejects a forged seller hint and never falls back to the platform token', async () => {
    await expect(service.getOrder('123', 'PAYMENT', '99')).rejects.toThrow();
    expect(payments.getPayment).not.toHaveBeenCalled();
    owners.getAccessToken.mockRejectedValue(new Error('Reconnect'));
    await expect(service.getOrder('123', 'PAYMENT', '42')).rejects.toThrow(
      'Reconnect',
    );
    expect(legacy.getOrder).not.toHaveBeenCalled();
  });
  it('keeps old orders on the original adapter', async () => {
    prisma.reservation.findUniqueOrThrow.mockResolvedValue({
      ...reservation,
      paymentResource: 'ORDER',
      paymentConnectionId: null,
    });
    await service.cancelOrder('123');
    expect(legacy.cancelOrder).toHaveBeenCalledWith('123');
    expect(payments.cancelPayment).not.toHaveBeenCalled();
  });

  it('validates a manual test credential against its seller application, independently of the integrator', async () => {
    prisma.reservation.findUnique.mockResolvedValue({
      ...reservation,
      paymentConnection: { ...connection, source: 'TEST_CREDENTIAL' },
    });
    payments.getPayment.mockResolvedValue({
      ...payment,
      applicationId: 'test-app',
    });
    await expect(
      service.getOrder('123', 'PAYMENT', '42'),
    ).resolves.toMatchObject({ id: '123' });
    payments.getPayment.mockResolvedValue(payment);
    await expect(service.getOrder('123', 'PAYMENT', '42')).rejects.toThrow();
  });

  it('rejects a test payment with application metadata when the expected test application is missing', async () => {
    prisma.reservation.findUnique.mockResolvedValue({
      ...reservation,
      paymentConnection: { ...connection, source: 'TEST_CREDENTIAL' },
    });
    environment.get.mockReturnValue(undefined);
    await expect(service.getOrder('123', 'PAYMENT', '42')).rejects.toThrow();
  });
  it('never creates a charge on a disconnected account', async () => {
    prisma.ownerPaymentConnection.findUniqueOrThrow.mockResolvedValue({
      ...connection,
      status: 'DISCONNECTED',
    });
    await expect(
      service.createPix(
        {
          reservationId: reservation.id,
          amountCents: 15000,
          description: 'Reserva',
          payerEmail: 'guest@example.com',
          payerFirstName: 'Guest',
        },
        connection.id,
      ),
    ).rejects.toThrow('conectar sua conta Mercado Pago');
    expect(owners.getAccessToken).not.toHaveBeenCalled();
    expect(payments.createPix).not.toHaveBeenCalled();
  });
});
