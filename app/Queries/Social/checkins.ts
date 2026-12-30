import { executeSql, sql } from '@stacksjs/database/runtime'

export function recentPlaceCheckin(userId: number, businessId: number) {
  return executeSql<{ id: number }>(sql`
    SELECT id FROM place_checkins
    WHERE user_id = ${userId} AND business_id = ${businessId}
      AND created_at >= datetime('now', '-6 hours')
    LIMIT 1
  `)
}

export function visiblePlaceCheckins(slug: string, viewerId: number, limit: number) {
  return executeSql(sql`
    SELECT pc.id, pc.user_id, pc.dish_name, pc.note, pc.created_at, u.name
    FROM place_checkins pc
    JOIN businesses b ON b.id = pc.business_id
    JOIN users u ON u.id = pc.user_id
    WHERE b.slug = ${slug} AND b.deleted_at IS NULL
      AND (pc.user_id = ${viewerId} OR NOT EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = pc.user_id AND p.is_public = 0))
    ORDER BY pc.id = (SELECT MAX(own.id) FROM place_checkins own WHERE own.business_id = b.id AND own.user_id = ${viewerId}) DESC,
      pc.created_at DESC, pc.id DESC
    LIMIT ${limit}
  `)
}
