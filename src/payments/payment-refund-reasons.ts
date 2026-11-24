export const RefundReason = {
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  DATES_TAKEN: 'DATES_TAKEN',
  RESERVATION_CLOSED: 'RESERVATION_CLOSED',
  DUPLICATE_PAYMENT: 'DUPLICATE_PAYMENT',
} as const;

export type RefundReason = (typeof RefundReason)[keyof typeof RefundReason];
