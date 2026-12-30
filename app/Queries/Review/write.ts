import { executeSql, sql, type Sql } from '@stacksjs/database/runtime'
import type { ReviewOrder } from '../../Actions/Review/write'

export function recordVote(reviewId: number, customerId: number, helpful: boolean) {
  return executeSql(sql`
    INSERT OR IGNORE INTO review_votes (uuid, business_review_id, customer_id, helpful)
    VALUES (${crypto.randomUUID()}, ${reviewId}, ${customerId}, ${helpful ? 1 : 0})
  `)
}

const REVIEW_ORDER_SQL: Record<ReviewOrder, Sql> = {
  newest: sql`r.id DESC`,
  highest: sql`r.rating DESC, r.id DESC`,
  lowest: sql`r.rating ASC, r.id DESC`,
  helpful: sql`r.helpful_count DESC, r.id DESC`,
}

export function visibleReviewRows(businessId: number, customerIds: number[], sort: ReviewOrder, needle: string, limit: number, offset: number) {
  const own = customerIds.length > 0
    ? sql`OR (r.held_at IS NOT NULL AND r.customer_id IN (${sql.list(customerIds)}))`
    : sql``
  const like = `%${needle.replace(/[\\%_]/g, '\\$&')}%`
  const search = needle
    ? sql`AND (r.title LIKE ${like} ESCAPE '\\' OR r.body LIKE ${like} ESCAPE '\\' OR r.dishes LIKE ${like} ESCAPE '\\' OR c.name LIKE ${like} ESCAPE '\\')`
    : sql``
  return executeSql(sql`
    SELECT r.*, c.name AS author_name, c.user_id AS author_user_id
    FROM business_reviews r
    LEFT JOIN customers c ON c.id = r.customer_id
    WHERE r.business_id = ${businessId} AND (r.is_published = 1 ${own})
      ${search}
    ORDER BY ${REVIEW_ORDER_SQL[sort]}
    LIMIT ${limit} OFFSET ${offset}
  `)
}
