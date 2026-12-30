import { executeSql, sql } from '@stacksjs/database/runtime'

export function recordFollow(followerId: number, followedId: number) {
  return executeSql(sql`INSERT OR IGNORE INTO taster_follows (follower_user_id, followed_user_id) VALUES (${followerId}, ${followedId})`)
}

export function listItemRows(listId: number) {
  return executeSql(sql`
    SELECT
      cli.business_id, cli.note, cli.recommended_dish, cli.position,
      b.slug, b.name, b.type, b.cuisine, b.city, b.latitude, b.longitude, b.rating_average, b.price_tier
    FROM curated_list_items cli
    JOIN businesses b ON b.id = cli.business_id
    WHERE cli.curated_list_id = ${listId}
      AND b.deleted_at IS NULL
    ORDER BY cli.position ASC, cli.id ASC
  `)
}

export function userListRows(userId: number) {
  return executeSql(sql`
    SELECT cl.slug, cl.title, cl.city, cl.is_public,
      (SELECT COUNT(*) FROM curated_list_items WHERE curated_list_id = cl.id) AS item_count
    FROM curated_lists cl
    WHERE cl.user_id = ${userId}
    ORDER BY cl.id DESC
    LIMIT 30
  `)
}

export function followedReviewRows(followed: number[], limit: number) {
  return executeSql(sql`
    SELECT u.name AS taster_name, b.slug AS business_slug, b.name AS business_name,
      br.rating, br.title AS note, br.dishes AS recommended_dish, br.created_at
    FROM business_reviews br
    JOIN customers c ON c.id = br.customer_id
    JOIN users u ON u.id = c.user_id
    LEFT JOIN profiles p ON p.user_id = u.id
    JOIN businesses b ON b.id = br.business_id
    WHERE c.user_id IN (${sql.list(followed)})
      AND COALESCE(p.is_public, 1) = 1
      AND br.is_published = 1
      AND br.rating >= 4
      AND b.deleted_at IS NULL
    ORDER BY br.id DESC
    LIMIT ${limit}
  `)
}

export function followedListRows(followed: number[], limit: number) {
  return executeSql(sql`
    SELECT u.name AS taster_name, b.slug AS business_slug, b.name AS business_name,
      cli.note, cli.recommended_dish, cli.created_at
    FROM curated_list_items cli
    JOIN curated_lists cl ON cl.id = cli.curated_list_id
    JOIN users u ON u.id = cl.user_id
    JOIN businesses b ON b.id = cli.business_id
    WHERE cl.user_id IN (${sql.list(followed)})
      AND cl.is_public = 1
      AND b.deleted_at IS NULL
    ORDER BY cli.id DESC
    LIMIT ${limit}
  `)
}

export function listsFeaturingBusiness(slug: string, limit: number) {
  return executeSql(sql`
    SELECT
      cl.id, cl.slug, cl.title, cl.city, cl.user_id,
      u.name AS author_name,
      cli.note, cli.recommended_dish,
      (SELECT COUNT(*) FROM curated_list_items all_i WHERE all_i.curated_list_id = cl.id) AS item_count
    FROM curated_list_items cli
    JOIN curated_lists cl ON cl.id = cli.curated_list_id
    JOIN businesses b ON b.id = cli.business_id
    JOIN users u ON u.id = cl.user_id
    WHERE b.slug = ${slug}
      AND b.deleted_at IS NULL
      AND cl.is_public = 1
    ORDER BY item_count DESC, cl.id DESC
    LIMIT ${limit}
  `)
}
