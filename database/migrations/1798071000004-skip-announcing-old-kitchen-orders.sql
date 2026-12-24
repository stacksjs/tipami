-- Orders that were already waiting for more than a day when kitchen alerts were
-- added are not news. One whose payment is still open rings when it is paid.
UPDATE "orders" SET "kitchen_notified_at" = CURRENT_TIMESTAMP
WHERE "status" = 'PENDING' AND "kitchen_notified_at" IS NULL AND "kitchen_acknowledged_at" IS NULL
  AND julianday("created_at") < julianday('now', '-1 day')
  AND (COALESCE("scheduled_for", '') = '' OR julianday("scheduled_for") < julianday('now', '-1 day'))
  AND NOT EXISTS (SELECT 1 FROM "payments" WHERE "payments"."order_id" = "orders"."id" AND "payments"."status" IN ('pending', 'processing'));
