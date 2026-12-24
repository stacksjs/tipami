-- Orders placed before every checkout had a deadline (app/Actions/Order/payment-deadline.ts).
-- Those still waiting for a card get half an hour from now. A bank debit that is
-- clearing keeps its order open whatever the deadline says.
UPDATE "orders" SET "checkout_wallet_expires_at" = CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 1800000
WHERE "status" = 'PENDING' AND "requires_checkout_payment" = 1 AND "tab_id" IS NULL
  AND "checkout_wallet_expires_at" IS NULL AND "total_amount" > 0
  AND NOT EXISTS (
    SELECT 1 FROM "payments" WHERE "payments"."order_id" = "orders"."id"
      AND ("payments"."status" IN ('succeeded', 'completed') OR "payments"."provider_captured_at" IS NOT NULL)
  );
