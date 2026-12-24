-- The key a sender's device gives a line, so one sent again after a lost answer
-- is kept once. (Hand-written: the table has no model.)
ALTER TABLE "kitchen_messages" ADD COLUMN "send_key" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "kitchen_messages_order_sender_send_key_unique" ON "kitchen_messages" ("order_id", "sender", "send_key");
