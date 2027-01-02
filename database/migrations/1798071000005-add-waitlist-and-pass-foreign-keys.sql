-- Enforce declared foreign keys on waitlist_entries and membership_passes for
-- existing SQLite databases created before 0000000333 carried REFERENCES clauses.
PRAGMA foreign_keys=OFF;
BEGIN;

CREATE TABLE "_qb_tmp_waitlist_entries" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "business_id" INTEGER NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "customer_id" INTEGER REFERENCES "customers"("id") ON DELETE SET NULL,
  "guest_name" TEXT NOT NULL,
  "party_size" INTEGER NOT NULL DEFAULT 2,
  "contact_phone" TEXT NOT NULL DEFAULT '',
  "quoted_wait_minutes" INTEGER NOT NULL DEFAULT 15,
  "status" TEXT NOT NULL DEFAULT 'waiting',
  "table_id" INTEGER REFERENCES "tables"("id") ON DELETE SET NULL,
  "notified_at" TEXT,
  "seated_at" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "_qb_tmp_waitlist_entries" (
  "id", "uuid", "business_id", "customer_id", "guest_name", "party_size",
  "contact_phone", "quoted_wait_minutes", "status", "table_id", "notified_at",
  "seated_at", "created_at", "updated_at"
)
SELECT
  "id", "uuid", "business_id", "customer_id", "guest_name", "party_size",
  "contact_phone", "quoted_wait_minutes", "status", "table_id", "notified_at",
  "seated_at", "created_at", "updated_at"
FROM "waitlist_entries";
INSERT INTO sqlite_sequence (name, seq)
  SELECT '_qb_tmp_waitlist_entries', seq FROM sqlite_sequence
  WHERE name = 'waitlist_entries'
    AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '_qb_tmp_waitlist_entries');
UPDATE sqlite_sequence
  SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'waitlist_entries'), seq))
  WHERE name = '_qb_tmp_waitlist_entries';
DROP TABLE "waitlist_entries";
ALTER TABLE "_qb_tmp_waitlist_entries" RENAME TO "waitlist_entries";
CREATE INDEX IF NOT EXISTS "waitlist_entries_business_status_idx" ON "waitlist_entries" ("business_id", "status");
CREATE INDEX IF NOT EXISTS "waitlist_entries_status_notified_instant_index" ON "waitlist_entries" ("status", julianday("notified_at"));

CREATE TABLE "_qb_tmp_membership_passes" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "uuid" TEXT NOT NULL UNIQUE,
  "user_id" INTEGER NOT NULL,
  "customer_id" INTEGER REFERENCES "customers"("id") ON DELETE SET NULL,
  "plan_code" TEXT NOT NULL DEFAULT 'local_coop_monthly',
  "status" TEXT NOT NULL DEFAULT 'active',
  "currency" TEXT NOT NULL DEFAULT 'usd',
  "monthly_cents" INTEGER NOT NULL DEFAULT 799,
  "waive_service_fee" INTEGER NOT NULL DEFAULT 1,
  "waive_priority_fee" INTEGER NOT NULL DEFAULT 1,
  "current_period_end" TEXT,
  "stripe_subscription_id" TEXT,
  "created_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT DEFAULT CURRENT_TIMESTAMP,
  "stripe_checkout_id" TEXT,
  "stripe_customer_id" TEXT,
  "cancel_at_period_end" INTEGER NOT NULL DEFAULT 0
);
INSERT INTO "_qb_tmp_membership_passes" (
  "id", "uuid", "user_id", "customer_id", "plan_code", "status", "currency",
  "monthly_cents", "waive_service_fee", "waive_priority_fee", "current_period_end",
  "stripe_subscription_id", "created_at", "updated_at", "stripe_checkout_id",
  "stripe_customer_id", "cancel_at_period_end"
)
SELECT
  "id", "uuid", "user_id", "customer_id", "plan_code", "status", "currency",
  "monthly_cents", "waive_service_fee", "waive_priority_fee", "current_period_end",
  "stripe_subscription_id", "created_at", "updated_at", "stripe_checkout_id",
  "stripe_customer_id", "cancel_at_period_end"
FROM "membership_passes";
INSERT INTO sqlite_sequence (name, seq)
  SELECT '_qb_tmp_membership_passes', seq FROM sqlite_sequence
  WHERE name = 'membership_passes'
    AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '_qb_tmp_membership_passes');
UPDATE sqlite_sequence
  SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'membership_passes'), seq))
  WHERE name = '_qb_tmp_membership_passes';
DROP TABLE "membership_passes";
ALTER TABLE "_qb_tmp_membership_passes" RENAME TO "membership_passes";
CREATE INDEX IF NOT EXISTS "membership_passes_user_status_idx" ON "membership_passes" ("user_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "membership_passes_subscription_unique" ON "membership_passes" ("stripe_subscription_id")
  WHERE stripe_subscription_id IS NOT NULL AND stripe_subscription_id != '';
CREATE UNIQUE INDEX IF NOT EXISTS "membership_passes_checkout_unique" ON "membership_passes" ("stripe_checkout_id")
  WHERE stripe_checkout_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS "membership_passes_status_period_end_instant_index" ON "membership_passes" ("status", julianday("current_period_end"));

CREATE TEMP TABLE "_qb_tmp_fk_guard" ("foreign_key_check" INTEGER NOT NULL ON CONFLICT ROLLBACK);
INSERT INTO temp."_qb_tmp_fk_guard" SELECT NULL FROM pragma_foreign_key_check('waitlist_entries') LIMIT 1;
INSERT INTO temp."_qb_tmp_fk_guard" SELECT NULL FROM pragma_foreign_key_check('membership_passes') LIMIT 1;
DROP TABLE temp."_qb_tmp_fk_guard";

COMMIT;
PRAGMA foreign_keys=ON;
