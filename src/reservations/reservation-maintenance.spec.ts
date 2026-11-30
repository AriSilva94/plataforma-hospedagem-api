import { Logger } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { EnvironmentService } from '../infrastructure/environment/environment.service';
import { ReservationMaintenance } from './reservation-maintenance';
import { ReservationsService } from './reservations.service';

jest.mock('bullmq');

describe('ReservationMaintenance', () => {
  const env: Record<string, string> = {
    NODE_ENV: 'development',
    REDIS_URL: 'redis://localhost:6379',
  };
  const environmentService = {
    get: (name: string) => env[name],
    getOrThrow: (name: string) => env[name],
  } as unknown as EnvironmentService;

  it('keeps the module alive when the tick scheduler cannot be registered', async () => {
    jest
      .spyOn(Queue.prototype, 'upsertJobScheduler')
      .mockRejectedValue(new Error('Connection is closed.'));
    const queueClose = jest.spyOn(Queue.prototype, 'close');
    const workerClose = jest.spyOn(Worker.prototype, 'close');
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const maintenance = new ReservationMaintenance(
      environmentService,
      {} as ReservationsService,
    );

    await expect(maintenance.onModuleInit()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('Connection is closed.'),
    );

    await maintenance.onModuleDestroy();
    expect(workerClose).toHaveBeenCalled();
    expect(queueClose).toHaveBeenCalled();
    logError.mockRestore();
  });
});
