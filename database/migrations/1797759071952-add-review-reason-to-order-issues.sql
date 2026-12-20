-- Why a support claim waits for a person: a short code (the self-serve policy's
-- reason, or the provider failure that stopped its refund) and, for provider
-- failures, the provider's own message, truncated. order_issues has no model,
-- so the columns are written here.
ALTER TABLE "order_issues" ADD COLUMN "review_reason" TEXT;
ALTER TABLE "order_issues" ADD COLUMN "review_detail" TEXT;
