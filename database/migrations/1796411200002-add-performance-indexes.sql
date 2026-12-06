-- Composite performance indexes eliminating verified full-table scans on hot discovery, ordering, board, and dispatch queries.
CREATE INDEX IF NOT EXISTS idx_businesses_deleted_lat_lng ON businesses (deleted_at, latitude, longitude);
CREATE INDEX IF NOT EXISTS idx_businesses_deleted_team ON businesses (deleted_at, team_id);
CREATE INDEX IF NOT EXISTS idx_businesses_source_id ON businesses (source, source_id);
CREATE INDEX IF NOT EXISTS idx_businesses_market_partner ON businesses (market_id, deleted_at, is_partner);
CREATE INDEX IF NOT EXISTS idx_businesses_deleted_city ON businesses (deleted_at, city);

CREATE INDEX IF NOT EXISTS idx_business_hours_biz_day ON business_hours (business_id, day_of_week);
CREATE INDEX IF NOT EXISTS idx_products_biz_avail ON products (business_id, is_available, archived_at);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id_desc ON orders (customer_id, id);
CREATE INDEX IF NOT EXISTS idx_orders_biz_status_created ON orders (business_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_market_type_status ON orders (market_id, order_type, status);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product_id ON order_items (product_id);
CREATE INDEX IF NOT EXISTS idx_order_item_modifiers_item_id ON order_item_modifiers (order_item_id);
CREATE INDEX IF NOT EXISTS idx_order_item_modifiers_mod_id ON order_item_modifiers (modifier_id);

CREATE INDEX IF NOT EXISTS idx_modifier_groups_prod_pos ON modifier_groups (product_id, deleted_at, position);
CREATE INDEX IF NOT EXISTS idx_modifiers_group_avail_pos ON modifiers (modifier_group_id, is_available, deleted_at, position);

CREATE INDEX IF NOT EXISTS idx_business_reviews_biz_pub_rating ON business_reviews (business_id, is_published, deleted_at, rating);
CREATE INDEX IF NOT EXISTS idx_business_reviews_order_id ON business_reviews (order_id);
CREATE INDEX IF NOT EXISTS idx_business_reviews_customer_id ON business_reviews (customer_id);

CREATE INDEX IF NOT EXISTS idx_business_photos_biz_pos ON business_photos (business_id, position, id);
CREATE INDEX IF NOT EXISTS idx_coupons_biz_active ON coupons (business_id, is_active, end_date);
CREATE INDEX IF NOT EXISTS idx_surplus_bags_active_rem_biz ON surplus_bags (is_active, quantity_remaining, business_id);
CREATE INDEX IF NOT EXISTS idx_delivery_stops_route_status_seq ON delivery_stops (delivery_route_id, status, sequence);
CREATE INDEX IF NOT EXISTS idx_review_photos_review_id ON review_photos (business_review_id);
CREATE INDEX IF NOT EXISTS idx_favorites_cust_biz ON favorites (customer_id, business_id);
CREATE INDEX IF NOT EXISTS idx_addresses_cust_id ON addresses (customer_id);
CREATE INDEX IF NOT EXISTS idx_jobs_queue_avail_res ON jobs (queue, available_at, reserved_at);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_order_party_kind ON ledger_entries (order_id, party_type, kind);
