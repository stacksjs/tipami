-- Hand-written: push_devices has no model.
-- One phone can ring for several kitchens. This takes over from
-- push_devices.business_id, which nothing reads any more and which stays for
-- the release before this one, in case a deploy is rolled back.
CREATE TABLE IF NOT EXISTS "push_device_kitchens" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "push_device_id" INTEGER NOT NULL REFERENCES "push_devices" ("id") ON DELETE CASCADE,
  "business_id" INTEGER NOT NULL REFERENCES "businesses" ("id") ON DELETE CASCADE,
  UNIQUE ("push_device_id", "business_id")
);
CREATE INDEX IF NOT EXISTS "push_device_kitchens_business_idx" ON "push_device_kitchens" ("business_id");
INSERT OR IGNORE INTO "push_device_kitchens" ("push_device_id", "business_id")
SELECT "push_devices"."id", "push_devices"."business_id" FROM "push_devices"
JOIN "businesses" ON "businesses"."id" = "push_devices"."business_id";
-- A courier's phone keeps the ID its offers are turned off by. The ID the same
-- phone signed up for order alerts with is kept beside it.
ALTER TABLE "push_devices" ADD COLUMN "alerts_uuid" TEXT;
CREATE INDEX IF NOT EXISTS "push_devices_alerts_uuid_idx" ON "push_devices" ("alerts_uuid");
