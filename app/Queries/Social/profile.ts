import { executeSql, sql } from '@stacksjs/database/runtime'

export function reserveHandle(userId: number, handle: string) {
  return executeSql(sql`INSERT OR IGNORE INTO profiles (user_id, handle) VALUES (${userId}, ${handle})`)
}

function publishedReviews(userId: number) {
  return sql`
    FROM business_reviews br
    JOIN customers c ON c.id = br.customer_id
    JOIN businesses b ON b.id = br.business_id
    WHERE c.user_id = ${userId} AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL`
}

export async function profileCounts(userId: number, viewerId: number | null) {
  const [counts] = await executeSql(sql`
    SELECT
      (SELECT COUNT(*) FROM review_photos rp WHERE rp.business_review_id IN (SELECT br.id ${publishedReviews(userId)})) AS photos,
      (SELECT COUNT(*) FROM taster_follows WHERE followed_user_id = ${userId}) AS followers,
      (SELECT COUNT(*) FROM taster_follows WHERE follower_user_id = ${userId}) AS following,
      EXISTS (SELECT 1 FROM taster_follows WHERE follower_user_id = ${viewerId} AND followed_user_id = ${userId}) AS following_them,
      (SELECT COUNT(*) FROM place_checkins WHERE user_id = ${userId}) AS checkins
  `)
  return {
    photos: Number(counts?.photos ?? 0),
    followers: Number(counts?.followers ?? 0),
    following: Number(counts?.following ?? 0),
    followingThem: Number(counts?.following_them ?? 0),
    checkinCount: Number(counts?.checkins ?? 0),
  }
}

export function profileRatings(userId: number) {
  return executeSql(sql`SELECT br.rating AS rating, COUNT(*) AS n ${publishedReviews(userId)} GROUP BY br.rating`)
}

export function profileLists(userId: number) {
  return executeSql(sql`
    SELECT
      cl.slug, cl.title, cl.city,
      (SELECT COUNT(*) FROM curated_list_items cli WHERE cli.curated_list_id = cl.id) AS item_count,
      (SELECT b2.slug FROM curated_list_items cli2 JOIN businesses b2 ON b2.id = cli2.business_id WHERE cli2.curated_list_id = cl.id AND b2.deleted_at IS NULL ORDER BY cli2.position ASC, cli2.id ASC LIMIT 1) AS first_slug,
      (SELECT b2.name FROM curated_list_items cli2 JOIN businesses b2 ON b2.id = cli2.business_id WHERE cli2.curated_list_id = cl.id AND b2.deleted_at IS NULL ORDER BY cli2.position ASC, cli2.id ASC LIMIT 1) AS first_name,
      (SELECT b2.cuisine FROM curated_list_items cli2 JOIN businesses b2 ON b2.id = cli2.business_id WHERE cli2.curated_list_id = cl.id AND b2.deleted_at IS NULL ORDER BY cli2.position ASC, cli2.id ASC LIMIT 1) AS first_cuisine
    FROM curated_lists cl
    WHERE cl.user_id = ${userId} AND cl.is_public = 1
    ORDER BY cl.id DESC
    LIMIT 12
  `)
}

export function profileCuisines(userId: number) {
  return executeSql(sql`
    SELECT b.cuisine AS cuisine, COUNT(*) AS n
    ${publishedReviews(userId)}
    AND b.cuisine IS NOT NULL AND TRIM(b.cuisine) != ''
    GROUP BY b.cuisine
    ORDER BY n DESC
    LIMIT 8
  `)
}

export function profilePhotos(userId: number) {
  return executeSql(sql`
    SELECT rp.url, rp.alt, b.slug, b.name AS business_name
    FROM review_photos rp
    JOIN business_reviews br ON br.id = rp.business_review_id
    JOIN customers c ON c.id = br.customer_id
    JOIN businesses b ON b.id = br.business_id
    WHERE c.user_id = ${userId} AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
    ORDER BY br.created_at DESC, rp.position ASC
    LIMIT 9
  `)
}

export function profilePeople(userId: number, direction: 'following' | 'followers') {
  const owner = direction === 'following' ? sql`f.follower_user_id` : sql`f.followed_user_id`
  const other = direction === 'following' ? sql`f.followed_user_id` : sql`f.follower_user_id`
  return executeSql(sql`
    SELECT u.id, u.name FROM taster_follows f
    JOIN users u ON u.id = ${other}
    LEFT JOIN profiles p ON p.user_id = u.id
    WHERE ${owner} = ${userId} AND (p.id IS NULL OR p.is_public = 1) ORDER BY f.id DESC LIMIT 8
  `)
}

export function savedPlaceRows(userId: number) {
  return executeSql(sql`
    SELECT b.slug, b.name, b.city, b.cuisine, b.type, b.rating_average, b.rating_count
    FROM favorites f
    JOIN customers c ON c.id = f.customer_id
    JOIN businesses b ON b.id = f.business_id
    WHERE c.user_id = ${userId} AND b.deleted_at IS NULL
    GROUP BY b.id
    ORDER BY MAX(f.id) DESC
    LIMIT 12
  `)
}
