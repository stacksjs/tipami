-- One buyer is recognised across customer rows by the delivery address their
-- orders went to (app/Actions/Order/buyer-identity.ts). The model cannot
-- declare an expression index, so it is written here.
CREATE INDEX IF NOT EXISTS "orders_delivery_address_key_index" ON "orders" (lower(trim("delivery_address")));
