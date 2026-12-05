CREATE TYPE "OwnerPaymentConnectionSource" AS ENUM ('OAUTH', 'TEST_CREDENTIAL');

ALTER TABLE "owner_payment_connections"
  ADD COLUMN "source" "OwnerPaymentConnectionSource" NOT NULL DEFAULT 'OAUTH',
  ALTER COLUMN "refresh_token_encrypted" DROP NOT NULL;

ALTER TABLE "owner_payment_connections"
  ADD CONSTRAINT "owner_payment_connections_source_refresh_check"
  CHECK (("source" = 'OAUTH' AND "refresh_token_encrypted" IS NOT NULL)
    OR ("source" = 'TEST_CREDENTIAL' AND "refresh_token_encrypted" IS NULL));
