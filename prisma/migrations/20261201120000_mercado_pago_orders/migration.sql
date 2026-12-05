ALTER TABLE "reservations" RENAME COLUMN "pix_qr_code_id" TO "payment_order_id";

ALTER INDEX "reservations_pix_qr_code_id_key" RENAME TO "reservations_payment_order_id_key";

ALTER TABLE "payments" DROP COLUMN "pix_qr_code_id";
