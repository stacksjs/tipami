-- Which lists name a place: its public page, its social proof and the trending
-- rail all start from the business. (Hand-written: the table has no model.)
CREATE INDEX IF NOT EXISTS "curated_list_items_business_id_index" ON "curated_list_items" ("business_id");
