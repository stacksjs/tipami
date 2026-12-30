import { executeSql, sql } from '@stacksjs/database/runtime'

export function followNotifications(userId: number, limit: number) {
  return executeSql(sql`
    SELECT f.id, f.follower_user_id AS actor_user_id, u.name AS actor_name,
      COALESCE(f.created_at, CURRENT_TIMESTAMP) AS at
    FROM taster_follows f
    JOIN users u ON u.id = f.follower_user_id
    WHERE f.followed_user_id = ${userId}
    ORDER BY f.id DESC
    LIMIT ${limit}
  `)
}

export function answerNotifications(userId: number, limit: number) {
  return executeSql(sql`
    SELECT pa.id, pa.user_id AS actor_user_id, u.name AS actor_name,
      pa.body AS excerpt, pa.created_at AS at,
      b.slug AS place_slug, b.name AS place_name
    FROM place_answers pa
    JOIN place_questions pq ON pq.id = pa.place_question_id
    JOIN businesses b ON b.id = pq.business_id
    JOIN users u ON u.id = pa.user_id
    WHERE pq.user_id = ${userId}
      AND pa.user_id != ${userId}
      AND pa.is_published = 1
      AND pq.is_published = 1
      AND b.deleted_at IS NULL
    ORDER BY pa.id DESC
    LIMIT ${limit}
  `)
}

export function helpfulNotifications(userId: number, limit: number) {
  return executeSql(sql`
    SELECT rv.id, c_voter.user_id AS actor_user_id,
      COALESCE(u_voter.name, c_voter.name, 'A diner') AS actor_name,
      br.title AS excerpt, rv.created_at AS at,
      b.slug AS place_slug, b.name AS place_name
    FROM review_votes rv
    JOIN business_reviews br ON br.id = rv.business_review_id
    JOIN customers c_author ON c_author.id = br.customer_id
    JOIN businesses b ON b.id = br.business_id
    LEFT JOIN customers c_voter ON c_voter.id = rv.customer_id
    LEFT JOIN users u_voter ON u_voter.id = c_voter.user_id
    WHERE c_author.user_id = ${userId}
      AND (c_voter.user_id IS NULL OR c_voter.user_id != ${userId})
      AND rv.helpful = 1
      AND br.deleted_at IS NULL
      AND b.deleted_at IS NULL
    ORDER BY rv.id DESC
    LIMIT ${limit}
  `)
}

export function ownerReplyNotifications(userId: number, limit: number) {
  return executeSql(sql`
    SELECT br.id, b.name AS actor_name, br.owner_response AS excerpt,
      COALESCE(NULLIF(br.owner_responded_at, ''), br.updated_at, br.created_at) AS at,
      b.slug AS place_slug, b.name AS place_name
    FROM business_reviews br
    JOIN customers c ON c.id = br.customer_id
    JOIN businesses b ON b.id = br.business_id
    WHERE c.user_id = ${userId}
      AND br.owner_response IS NOT NULL
      AND TRIM(br.owner_response) != ''
      AND br.deleted_at IS NULL
      AND b.deleted_at IS NULL
    ORDER BY julianday(COALESCE(NULLIF(br.owner_responded_at, ''), br.updated_at, br.created_at)) DESC, br.id DESC
    LIMIT ${limit}
  `)
}

export function storeLastRead(userId: number, at: string) {
  return executeSql(sql`
    INSERT INTO social_notifications_read (user_id, last_read_at) VALUES (${userId}, ${at})
    ON CONFLICT(user_id) DO UPDATE SET last_read_at = excluded.last_read_at
  `)
}
