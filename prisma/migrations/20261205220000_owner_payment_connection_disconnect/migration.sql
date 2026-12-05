ALTER TYPE "OwnerPaymentConnectionStatus" ADD VALUE 'DISCONNECTED';

DROP INDEX "owner_payment_connections_owner_profile_id_key";

CREATE INDEX "owner_payment_connections_owner_profile_id_idx" ON "owner_payment_connections"("owner_profile_id");

CREATE UNIQUE INDEX "owner_payment_connections_active_owner_key" ON "owner_payment_connections"("owner_profile_id") WHERE "status" IN ('CONNECTED', 'REAUTH_REQUIRED');
