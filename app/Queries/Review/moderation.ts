import { executeSql, sql } from '@stacksjs/database/runtime'

export const pendingFlagRows = sql`
  FROM review_flags rf
  JOIN business_reviews br ON br.id = rf.business_review_id
  JOIN businesses b ON b.id = br.business_id
  WHERE rf.status = 'pending'
`

export function pendingFlagRecords() {
  return executeSql(sql`
    SELECT
      rf.id, rf.uuid, rf.business_review_id, rf.reason, rf.details, rf.status, rf.created_at,
      br.business_id, br.title AS review_title, br.body AS review_body,
      b.name AS business_name
    ${pendingFlagRows}
    ORDER BY rf.id ASC
    LIMIT 100
  `)
}

const heldReviewFilter = sql`br.held_at IS NOT NULL AND br.is_published = 0 AND br.deleted_at IS NULL`

export const heldReviewRows = sql`
  FROM business_reviews br
  JOIN businesses b ON b.id = br.business_id
  WHERE ${heldReviewFilter}
`

export function heldReviewRecords() {
  return executeSql(sql`
    SELECT br.id, br.business_id, br.rating, br.title, br.body, br.held_at,
      b.name AS business_name, b.slug AS business_slug, c.name AS author_name
    FROM business_reviews br
    JOIN businesses b ON b.id = br.business_id
    LEFT JOIN customers c ON c.id = br.customer_id
    WHERE ${heldReviewFilter}
    ORDER BY br.id ASC
    LIMIT 100
  `)
}
