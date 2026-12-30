import { executeSql, sql } from '@stacksjs/database/runtime'
import { regionalBusinessCondition } from './region'

export function featuredTasterRows(market: string, search: string, regionPlaces: string | undefined, limit: number) {
  const marketScoreSql = market
    ? sql`EXISTS (
        SELECT 1 FROM business_reviews br
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        JOIN markets m ON m.id = b.market_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL AND m.slug = ${market}
      )`
    : sql`1`
  const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`
  const searchWhere = search
    ? sql`AND (u.name LIKE ${like} ESCAPE '\\' OR p.city LIKE ${like} ESCAPE '\\' OR p.bio LIKE ${like} ESCAPE '\\' OR p.handle LIKE ${like} ESCAPE '\\')`
    : sql``
  return executeSql(sql`
    SELECT
      p.user_id,
      p.handle,
      p.bio,
      p.city,
      u.name,
      (${marketScoreSql}) AS in_market,
      (
        SELECT COUNT(*) FROM business_reviews br
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ) AS review_count,
      (
        SELECT COUNT(*) FROM review_photos rp
        JOIN business_reviews br ON br.id = rp.business_review_id
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ) AS photo_count,
      (
        SELECT COUNT(*) FROM curated_lists cl
        WHERE cl.user_id = p.user_id AND cl.is_public = 1
      ) AS list_count,
      (
        SELECT COUNT(*) FROM taster_follows tf
        WHERE tf.followed_user_id = p.user_id
      ) AS follower_count
    FROM profiles p
    JOIN users u ON u.id = p.user_id
    WHERE p.is_public = 1
      ${searchWhere}
      AND (
        EXISTS (
          SELECT 1 FROM business_reviews br
          JOIN customers c ON c.id = br.customer_id
          ${regionPlaces ? sql`JOIN businesses b ON b.id = br.business_id` : sql``}
          WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL
            ${regionPlaces ? sql`AND b.deleted_at IS NULL AND ${regionalBusinessCondition(regionPlaces)}` : sql``}
        )
        OR EXISTS (
          SELECT 1 FROM curated_lists cl
          ${regionPlaces ? sql`JOIN curated_list_items cli ON cli.curated_list_id = cl.id JOIN businesses b ON b.id = cli.business_id` : sql``}
          WHERE cl.user_id = p.user_id AND cl.is_public = 1
            ${regionPlaces ? sql`AND b.deleted_at IS NULL AND ${regionalBusinessCondition(regionPlaces)}` : sql``}
        )
      )
    ORDER BY in_market DESC, (review_count * 2 + list_count * 3 + follower_count) DESC, p.user_id ASC
    LIMIT ${limit}
  `)
}

export function overlappingPlaces(tasterIds: number[], viewer: number) {
  const tasters = sql.list(tasterIds)
  return executeSql(sql`
    SELECT other_uid, COUNT(DISTINCT business_id) AS overlap
    FROM (
      SELECT c.user_id AS other_uid, br.business_id
      FROM business_reviews br
      JOIN customers c ON c.id = br.customer_id
      WHERE c.user_id IN (${tasters}) AND br.is_published = 1 AND br.deleted_at IS NULL
      UNION
      SELECT c.user_id AS other_uid, f.business_id
      FROM favorites f
      JOIN customers c ON c.id = f.customer_id
      WHERE c.user_id IN (${tasters})
    ) other_places
    WHERE other_places.business_id IN (
      SELECT br.business_id FROM business_reviews br JOIN customers c ON c.id = br.customer_id WHERE c.user_id = ${viewer} AND br.deleted_at IS NULL
      UNION
      SELECT f.business_id FROM favorites f JOIN customers c ON c.id = f.customer_id WHERE c.user_id = ${viewer}
    )
    GROUP BY other_uid
  `)
}

export function featuredListRows(market: string, regionPlaces: string | undefined, limit: number) {
  const inMarketSql = market
    ? sql`EXISTS (
        SELECT 1 FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        JOIN markets m ON m.id = b.market_id
        WHERE cli.curated_list_id = cl.id AND m.slug = ${market} AND b.deleted_at IS NULL
      )`
    : sql`1`
  return executeSql(sql`
    SELECT
      cl.id,
      cl.slug,
      cl.title,
      cl.description,
      cl.city,
      cl.user_id,
      u.name AS author_name,
      (${inMarketSql}) AS in_market,
      (
        SELECT COUNT(*) FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
      ) AS item_count
    FROM curated_lists cl
    JOIN users u ON u.id = cl.user_id
    WHERE cl.is_public = 1
      AND EXISTS (
        SELECT 1 FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
          ${regionPlaces ? sql`AND ${regionalBusinessCondition(regionPlaces)}` : sql``}
      )
    ORDER BY in_market DESC, item_count DESC, cl.id DESC
    LIMIT ${limit}
  `)
}

export function listPreviewRows(listIds: number[], regionPlaces?: string) {
  return executeSql(sql`
    SELECT
      cli.curated_list_id,
      b.slug, b.name, b.type, b.cuisine, b.city
    FROM curated_list_items cli
    JOIN businesses b ON b.id = cli.business_id
    WHERE cli.curated_list_id IN (${sql.list(listIds)})
      AND b.deleted_at IS NULL
    ORDER BY ${regionPlaces ? sql`${regionalBusinessCondition(regionPlaces)} DESC, ` : sql``}cli.position ASC, cli.id ASC
  `)
}

export function followedProofRows(followed: number[], businessSlugs?: string[]) {
  const followedIds = sql.list(followed)
  const slugFilter = businessSlugs?.length
    ? sql`AND b.slug IN (${sql.list(businessSlugs.slice(0, 120))})`
    : sql``

  return Promise.all([
    executeSql(sql`
      SELECT b.slug, u.id AS user_id, u.name, MAX(br.rating) AS rating
      FROM business_reviews br
      JOIN customers c ON c.id = br.customer_id
      JOIN users u ON u.id = c.user_id
      JOIN businesses b ON b.id = br.business_id
      WHERE c.user_id IN (${followedIds})
        AND br.is_published = 1
        AND br.deleted_at IS NULL
        AND br.rating >= 4
        AND b.deleted_at IS NULL
        ${slugFilter}
      GROUP BY b.slug, u.id
    `),
    executeSql(sql`
      SELECT b.slug, u.id AS user_id, u.name, cl.title AS list_title
      FROM curated_list_items cli
      JOIN curated_lists cl ON cl.id = cli.curated_list_id
      JOIN users u ON u.id = cl.user_id
      JOIN businesses b ON b.id = cli.business_id
      WHERE cl.user_id IN (${followedIds})
        AND cl.is_public = 1
        AND b.deleted_at IS NULL
        ${slugFilter}
    `),
  ])
}

export function dishSignalRows(market: string, days: number, limit: number) {
  const inMarket = market ? sql`AND b.market_id = (SELECT id FROM markets WHERE slug = ${market})` : sql``
  return executeSql(sql`
    WITH signals AS (
      SELECT oi.product_id, COUNT(DISTINCT o.id) AS orders, 0 AS picks
      FROM orders o
      JOIN businesses b ON b.id = o.business_id
      JOIN order_items oi ON oi.order_id = o.id
      WHERE o.status NOT IN ('CANCELLED', 'REFUNDED') AND julianday(o.created_at) >= julianday('now', ${`-${days} days`}) ${inMarket}
      GROUP BY oi.product_id
      UNION ALL
      SELECT p.id, 0, COUNT(*)
      FROM curated_list_items cli
      JOIN businesses b ON b.id = cli.business_id
      JOIN products p ON p.business_id = cli.business_id
      WHERE trim(cli.recommended_dish) <> '' AND trim(p.name) <> '' AND instr(lower(cli.recommended_dish), lower(p.name)) > 0 ${inMarket}
      GROUP BY p.id
    )
    SELECT product_id, SUM(orders) AS orders, SUM(picks) AS picks FROM signals
    GROUP BY product_id
    ORDER BY SUM(orders) + SUM(picks) * 5 DESC, product_id
    LIMIT ${limit}
  `)
}

export function trendingDishRows(signals: string, market: string, limit: number) {
  return executeSql(sql`
    WITH signals AS (
      SELECT CAST(json_extract(value, '$.productId') AS INTEGER) AS product_id,
        json_extract(value, '$.orders') AS orders, json_extract(value, '$.picks') AS picks
      FROM json_each(${signals})
    ), orderable AS (
      SELECT
        p.id, p.name AS dish_name, p.price AS price_cents,
        b.slug AS business_slug, b.name AS business_name, b.type AS business_type, b.cuisine, b.city, b.rating_average,
        COALESCE(m.currency, 'usd') AS currency,
        COALESCE(signals.orders, 0) AS order_mentions, COALESCE(signals.picks, 0) AS list_mentions,
        ROW_NUMBER() OVER (
          PARTITION BY b.id ORDER BY COALESCE(signals.orders, 0) + COALESCE(signals.picks, 0) * 5 DESC, p.id
        ) AS place_rank
      FROM businesses b
      JOIN products p ON p.business_id = b.id
      LEFT JOIN markets m ON m.id = b.market_id
      LEFT JOIN signals ON signals.product_id = p.id
      WHERE b.deleted_at IS NULL
        AND b.is_partner = 1
        AND COALESCE(julianday(b.orders_paused_until) > julianday('now'), 0) = 0
        AND COALESCE(p.is_available, 1) = 1
        ${market ? sql`AND m.slug = ${market}` : sql``}
    )
    SELECT * FROM orderable
    -- One dish a kitchen, so none dominates the rail.
    WHERE place_rank = 1
    ORDER BY order_mentions + list_mentions * 5 DESC, rating_average DESC, id
    LIMIT ${limit}
  `)
}

export function recentlyOrderedPlaces(customerIds: number[]) {
  return executeSql(sql`
    SELECT DISTINCT b.slug, b.name, b.type, b.cuisine, b.prep_time_minutes, MAX(o.id) AS last_order
    FROM orders o
    JOIN businesses b ON b.id = o.business_id
    WHERE o.customer_id IN (${sql.list(customerIds)}) AND b.deleted_at IS NULL AND b.is_partner = 1
    GROUP BY b.id
    ORDER BY last_order DESC
    LIMIT 10
  `)
}
