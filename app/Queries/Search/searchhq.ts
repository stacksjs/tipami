import { executeSql, sql } from '@stacksjs/database/runtime'

/** Live businesses for SearchHQ indexing. */
export function indexablePlaces() {
  return executeSql(sql`
    SELECT b.id, b.slug, b.name, b.type, b.cuisine, b.description, b.city,
      b.is_partner, b.rating_average, b.rating_count, m.slug AS market_slug
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.deleted_at IS NULL
  `)
}

/** One live business for incremental SearchHQ indexing, or empty if soft-deleted. */
export function indexablePlaceById(businessId: number) {
  return executeSql(sql`
    SELECT b.id, b.slug, b.name, b.type, b.cuisine, b.description, b.city,
      b.is_partner, b.rating_average, b.rating_count, m.slug AS market_slug
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.id = ${businessId}
      AND b.deleted_at IS NULL
    LIMIT 1
  `)
}

/** Active partner dishes for SearchHQ indexing. */
export function indexableDishes() {
  return executeSql(sql`
    SELECT p.id, p.business_id, p.category_id, p.name, p.description, p.dietary_tags,
      p.price AS price_cents, b.slug AS business_slug, b.name AS business_name,
      m.slug AS market_slug, m.currency
    FROM products p
    JOIN businesses b ON b.id = p.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.deleted_at IS NULL
      AND b.is_partner = 1
      AND p.is_available = 1
      AND p.archived_at IS NULL
  `)
}

/** One active partner dish for incremental SearchHQ indexing, or empty if hidden/archived. */
export function indexableDishById(productId: number) {
  return executeSql(sql`
    SELECT p.id, p.business_id, p.category_id, p.name, p.description, p.dietary_tags,
      p.price AS price_cents, b.slug AS business_slug, b.name AS business_name,
      m.slug AS market_slug, m.currency
    FROM products p
    JOIN businesses b ON b.id = p.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE p.id = ${productId}
      AND b.deleted_at IS NULL
      AND b.is_partner = 1
      AND p.is_available = 1
      AND p.archived_at IS NULL
    LIMIT 1
  `)
}

/** Active dishes for one business, used after bulk menu imports. */
export function indexableDishesForBusiness(businessId: number) {
  return executeSql(sql`
    SELECT p.id, p.business_id, p.category_id, p.name, p.description, p.dietary_tags,
      p.price AS price_cents, b.slug AS business_slug, b.name AS business_name,
      m.slug AS market_slug, m.currency
    FROM products p
    JOIN businesses b ON b.id = p.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE p.business_id = ${businessId}
      AND b.deleted_at IS NULL
      AND b.is_partner = 1
      AND p.is_available = 1
      AND p.archived_at IS NULL
  `)
}
