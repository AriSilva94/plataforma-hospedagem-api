ALTER TABLE "owner_payment_connections"
  ADD COLUMN "live_mode" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "owner_payment_connections"
  ADD CONSTRAINT "owner_payment_connections_test_credential_live_mode_check"
  CHECK ("source" = 'OAUTH' OR "live_mode" = false);
