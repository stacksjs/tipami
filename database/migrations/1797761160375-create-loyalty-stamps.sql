-- One row per punch-card stamp, keyed by the delivered order that earned it.
-- The unique order_id is what makes a repeated delivery event harmless, and
-- revoked_at is set while the order stands fully refunded, so the stamp it
-- added to the card is taken back (and given back if that refund fails).
CREATE TABLE IF NOT EXISTS loyalty_stamps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL UNIQUE,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  loyalty_card_id INTEGER NOT NULL REFERENCES loyalty_cards(id),
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  revoked_at TEXT,
  -- 1 when revoking actually took a stamp off the card. A card redeemed in
  -- the meantime may have had none left to take, and then restoring the
  -- stamp must not add one.
  reclaimed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_stamps_order_id_unique ON loyalty_stamps (order_id);
CREATE INDEX IF NOT EXISTS loyalty_stamps_card ON loyalty_stamps (loyalty_card_id);
