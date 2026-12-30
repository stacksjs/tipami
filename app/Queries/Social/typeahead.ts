import { executeSql, sql, type Sql } from '@stacksjs/database/runtime'

export function searchCandidates(market: string, variants: readonly string[]) {
  const candidates = (columns: Sql) => sql.join([
    sql`(${columns}) GLOB '*[^ -~]*'`,
    ...variants.map(variant => sql`instr(lower(${columns}), ${variant}) > 0`),
  ], sql` OR `)
  const placeText = sql`b.name || ' ' || COALESCE(b.cuisine,'') || ' ' || COALESCE(b.description,'') || ' ' || COALESCE(b.city,'')`
  const dishText = sql`p.name || ' ' || COALESCE(p.description,'') || ' ' || COALESCE(p.dietary_tags,'')`
  const scope = market ? sql`AND m.slug = ${market}` : sql``
  return {
    places: sql`
      SELECT b.slug, b.name, b.type, b.cuisine, b.city, b.rating_average, ${placeText} AS search_text
      FROM businesses b
      ${market ? sql`JOIN markets m ON m.id = b.market_id` : sql``}
      WHERE b.deleted_at IS NULL
        ${scope}
        AND (${candidates(placeText)})
      ORDER BY b.is_partner DESC, b.rating_count DESC, b.name ASC, b.id
    `,
    dishes: sql`
      SELECT p.id, p.business_id, p.category_id, p.name, p.price AS price_cents, b.slug AS business_slug,
        b.name AS business_name, m.currency, ${dishText} AS search_text
      FROM products p
      JOIN businesses b ON b.id = p.business_id
      LEFT JOIN markets m ON m.id = b.market_id
      WHERE b.deleted_at IS NULL
        AND b.is_partner = 1 AND p.is_available = 1 AND p.archived_at IS NULL
        ${scope}
        AND (${candidates(dishText)})
      ORDER BY p.name ASC, p.id
    `,
  }
}

export function matchingLists(like: string, limit: number) {
  return executeSql(sql`
    SELECT cl.slug, cl.title, cl.city,
      (SELECT COUNT(*) FROM curated_list_items cli WHERE cli.curated_list_id = cl.id) AS item_count
    FROM curated_lists cl
    WHERE cl.is_public = 1
      AND (cl.title LIKE ${like} ESCAPE '\\' OR cl.description LIKE ${like} ESCAPE '\\' OR cl.city LIKE ${like} ESCAPE '\\')
    ORDER BY item_count DESC, cl.id DESC
    LIMIT ${limit}
  `)
}

export function matchingTasters(like: string, limit: number) {
  return executeSql(sql`
    SELECT p.handle, p.city, u.name
    FROM profiles p
    JOIN users u ON u.id = p.user_id
    WHERE p.is_public = 1
      AND (u.name LIKE ${like} ESCAPE '\\' OR p.city LIKE ${like} ESCAPE '\\' OR p.bio LIKE ${like} ESCAPE '\\')
    ORDER BY p.id ASC
    LIMIT ${limit}
  `)
}

export function candidateBatch(query: Sql, limit: number, offset: number) {
  return executeSql(sql`${query} LIMIT ${limit} OFFSET ${offset}`)
}
