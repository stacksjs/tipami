-- Time-ordered reads that poll or sweep, indexed by the instant rather than
-- the text of the timestamp.
--
-- These columns hold more than one spelling of a time: SQLite's
-- `YYYY-MM-DD HH:MM:SS`, the framework's `YYYY-MM-DDTHH:MM:SS.sss`, and
-- `Date#toISOString()` with its `Z`. The texts do not sort as the instants do
-- (a space sorts before `T`, so on the same day every space-spelled row comes
-- first), which is why the queries compare `julianday(column)`. A plain index
-- on the column cannot serve that, and each of these read the whole table:
-- the merchant board's recent history and 26-hour takings on every poll, the
-- kitchen escalation every two minutes, and the housekeeping sweep every five.
-- An index on the expression lets SQLite search and order by the instant.
--
-- The model cannot declare an expression index, so it is written here.
CREATE INDEX IF NOT EXISTS "orders_business_created_instant_index" ON "orders" ("business_id", julianday("created_at"));
CREATE INDEX IF NOT EXISTS "orders_status_created_instant_index" ON "orders" ("status", julianday("created_at"));
CREATE INDEX IF NOT EXISTS "waitlist_entries_status_notified_instant_index" ON "waitlist_entries" ("status", julianday("notified_at"));
CREATE INDEX IF NOT EXISTS "group_orders_status_created_instant_index" ON "group_orders" ("status", julianday("created_at"));
CREATE INDEX IF NOT EXISTS "membership_passes_status_period_end_instant_index" ON "membership_passes" ("status", julianday("current_period_end"));
