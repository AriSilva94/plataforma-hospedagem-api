import { Logger } from '@nestjs/common';

export function recordOAuthFailure(
  logger: Logger,
  details: Record<string, string | number | boolean>,
): void {
  const event = { event: 'owner_payment_oauth_failed', ...details };
  logger.warn(event);
}
