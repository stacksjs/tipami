-- Who used which promo code on which order. A code's per-customer limit is
-- counted here, across every identity of the buyer. A cancelled order gives
-- its use back (released_at), so it no longer counts.
CREATE TABLE IF NOT EXISTS promo_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL UNIQUE,
  coupon_id INTEGER NOT NULL REFERENCES coupons(id),
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  customer_id INTEGER REFERENCES customers(id),
  user_id INTEGER REFERENCES users(id),
  released_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS promo_redemptions_coupon_customer ON promo_redemptions (coupon_id, customer_id);
CREATE INDEX IF NOT EXISTS promo_redemptions_coupon_user ON promo_redemptions (coupon_id, user_id);

-- Orders already placed with a code count towards it.
INSERT INTO promo_redemptions (uuid, coupon_id, order_id, customer_id, user_id, released_at, created_at)
SELECT lower(hex(randomblob(16))), orders.coupon_id, orders.id, orders.customer_id, customers.user_id,
  CASE WHEN orders.status = 'CANCELLED' THEN CURRENT_TIMESTAMP END, COALESCE(orders.created_at, CURRENT_TIMESTAMP)
FROM orders
JOIN coupons ON coupons.id = orders.coupon_id
LEFT JOIN customers ON customers.id = orders.customer_id
WHERE orders.coupon_id IS NOT NULL;
