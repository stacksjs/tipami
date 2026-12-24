-- Whether Stripe has been asked for this refund, and under which key. A refund
-- that was never asked for can be asked for on a recheck. Ones already being
-- worked on may have been, under the key that named no attempt.
ALTER TABLE "order_issues" ADD COLUMN "refund_attempt" TEXT;
UPDATE "order_issues" SET "refund_attempt" = 'legacy'
WHERE "stripe_refund_id" IS NULL AND "status" IN ('refund_processing', 'refund_uncertain');
