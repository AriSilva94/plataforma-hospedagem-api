CREATE TYPE "PaymentResource" AS ENUM ('ORDER', 'PAYMENT');
CREATE TYPE "OwnerPaymentConnectionStatus" AS ENUM ('CONNECTED', 'REAUTH_REQUIRED');

CREATE TABLE "owner_payment_connections" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "owner_profile_id" UUID NOT NULL,
  "seller_id" TEXT NOT NULL,
  "access_token_encrypted" TEXT NOT NULL,
  "refresh_token_encrypted" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "status" "OwnerPaymentConnectionStatus" NOT NULL DEFAULT 'CONNECTED',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "owner_payment_connections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "owner_payment_connections_owner_profile_id_fkey" FOREIGN KEY ("owner_profile_id") REFERENCES "owner_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "owner_payment_connections_owner_profile_id_key" ON "owner_payment_connections"("owner_profile_id");
CREATE UNIQUE INDEX "owner_payment_connections_seller_id_key" ON "owner_payment_connections"("seller_id");

CREATE TABLE "owner_payment_oauth_attempts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "owner_profile_id" UUID NOT NULL,
  "session_id" UUID NOT NULL,
  "state_hash" TEXT NOT NULL,
  "code_verifier_encrypted" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "owner_payment_oauth_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "owner_payment_oauth_attempts_owner_profile_id_fkey" FOREIGN KEY ("owner_profile_id") REFERENCES "owner_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "owner_payment_oauth_attempts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "owner_payment_oauth_attempts_state_hash_key" ON "owner_payment_oauth_attempts"("state_hash");
CREATE INDEX "owner_payment_oauth_attempts_expires_at_idx" ON "owner_payment_oauth_attempts"("expires_at");

ALTER TABLE "reservations" ADD COLUMN "payment_resource" "PaymentResource" NOT NULL DEFAULT 'ORDER', ADD COLUMN "payment_connection_id" UUID;
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_payment_connection_id_fkey" FOREIGN KEY ("payment_connection_id") REFERENCES "owner_payment_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_payment_receiver_check" CHECK (("payment_resource" = 'ORDER' AND "payment_connection_id" IS NULL) OR ("payment_resource" = 'PAYMENT' AND "payment_connection_id" IS NOT NULL));
ALTER TABLE "processed_webhook_events" ADD COLUMN "seller_id" TEXT, ADD COLUMN "resource_type" "PaymentResource" NOT NULL DEFAULT 'ORDER';
