-- What the buyer was credited for a swapped or removed dish on a paid order,
-- and how much of it was tax. The order keeps the amounts it was paid with, so
-- reports, cancellations and later changes count these against it.
-- `original_name` keeps what was ordered once the line carries its replacement.
ALTER TABLE "order_substitutions" ADD COLUMN "original_name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "order_substitutions" ADD COLUMN "credit_cents" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "order_substitutions" ADD COLUMN "tax_credit_cents" INTEGER NOT NULL DEFAULT 0;
