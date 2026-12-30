import type { Sql } from '@stacksjs/database/runtime'
import { executeSql, sql } from '@stacksjs/database/runtime'

/**
 * Personal data the models do not declare.
 *
 * A model says whose its rows are and what erasure does to them in its `gdpr`
 * trait, and the framework erases and exports from that. What is here is the
 * rest: tables with no model, and rows whose erasure is more than clearing
 * columns. `tests/unit/account-erasure.test.ts` fails when a table that names
 * a person is in neither place nor in `HOLDS_NOTHING_PERSONAL`.
 */
interface PersonalTable {
  /** Which rows are this account's. */
  rows: Sql
  /** What erasure does: delete the row, or this SET clause. */
  erase: 'delete' | Sql
  /** What the person gets when they download their data. Empty for rows that repeat what is exported elsewhere. */
  export: string[]
}

function customersFor(userId: number) {
  return sql`SELECT id FROM customers WHERE user_id = ${userId}`
}

function ordersFor(userId: number) {
  return sql`SELECT id FROM orders WHERE customer_id IN (${customersFor(userId)})`
}

export function personalTables(userId: number): Record<string, PersonalTable> {
  const CUSTOMERS = customersFor(userId)
  const COURIERS = sql`SELECT id FROM couriers WHERE user_id = ${userId}`
  const ORDERS = ordersFor(userId)
  const GROUPS = sql`SELECT id FROM group_orders WHERE customer_id IN (${CUSTOMERS})`
  /** Only a confirmed address: anybody can sign up with somebody else's. */
  const EMAIL = sql`SELECT LOWER(email) FROM users WHERE id = ${userId} AND email_verified_at IS NOT NULL`

  /** In the order they are erased: what points at a row goes before it. */
  return {
    review_photos: {
      rows: sql`business_review_id IN (SELECT id FROM business_reviews WHERE customer_id IN (${CUSTOMERS}))`,
      erase: 'delete',
      export: ['url', 'alt', 'created_at'],
    },
    business_reviews: {
      rows: sql`customer_id IN (${CUSTOMERS})`,
      erase: sql`title = '', body = '', tags = '', dishes = '', is_published = 0, deleted_at = CURRENT_TIMESTAMP`,
      export: ['rating', 'title', 'body', 'tags', 'dishes', 'created_at'],
    },
    reviews: { rows: sql`customer_id IN (${CUSTOMERS})`, erase: 'delete', export: ['rating', 'title', 'content', 'created_at'] },
    review_flags: { rows: sql`customer_id IN (${CUSTOMERS})`, erase: sql`details = ''`, export: ['reason', 'details', 'created_at'] },
    place_answers: { rows: sql`user_id = ${userId}`, erase: sql`body = '', is_published = 0`, export: ['body', 'created_at'] },
    place_questions: { rows: sql`user_id = ${userId}`, erase: sql`body = '', is_published = 0`, export: ['body', 'created_at'] },
    place_checkins: { rows: sql`user_id = ${userId}`, erase: 'delete', export: ['business_id', 'dish_name', 'note', 'created_at'] },
    curated_list_items: {
      rows: sql`curated_list_id IN (SELECT id FROM curated_lists WHERE user_id = ${userId})`,
      erase: 'delete',
      export: ['business_id', 'note', 'recommended_dish'],
    },
    curated_lists: { rows: sql`user_id = ${userId}`, erase: 'delete', export: ['title', 'description', 'city', 'created_at'] },
    taster_follows: { rows: sql`(follower_user_id = ${userId} OR followed_user_id = ${userId})`, erase: 'delete', export: ['follower_user_id', 'followed_user_id', 'created_at'] },
    social_notifications_read: { rows: sql`user_id = ${userId}`, erase: 'delete', export: [] },
    push_devices: {
      rows: sql`(user_id = ${userId} OR customer_id IN (${CUSTOMERS}) OR courier_id IN (${COURIERS}))`,
      erase: 'delete',
      export: ['platform', 'locale', 'created_at'],
    },
    table_reservations: {
      rows: sql`customer_id IN (${CUSTOMERS})`,
      erase: sql`guest_name = '', guest_phone = '', notes = '', status = CASE status WHEN 'confirmed' THEN 'cancelled' ELSE status END`,
      export: ['business_id', 'guest_name', 'guest_phone', 'party_size', 'reserved_date', 'time_slot', 'notes', 'status'],
    },
    waitlist_entries: {
      rows: sql`customer_id IN (${CUSTOMERS})`,
      erase: sql`guest_name = '', contact_phone = '', status = CASE WHEN status IN ('waiting', 'notified') THEN 'cancelled' ELSE status END`,
      export: ['business_id', 'guest_name', 'contact_phone', 'party_size', 'status', 'created_at'],
    },
    group_order_shares: { rows: sql`group_order_id IN (${GROUPS})`, erase: sql`member_name = ''`, export: [] },
    group_checkouts: { rows: sql`group_order_id IN (${GROUPS})`, erase: sql`checkout = '{}'`, export: [] },
    order_adjustments: { rows: sql`kind = 'address' AND order_id IN (${ORDERS})`, erase: sql`payload = '{}'`, export: [] },
    // Both sides of the chat: what a kitchen answers repeats what it was told.
    kitchen_messages: { rows: sql`order_id IN (${ORDERS})`, erase: sql`body = ''`, export: ['order_id', 'sender', 'body', 'created_at'] },
    order_idempotency: { rows: sql`order_id IN (${ORDERS})`, erase: sql`receipt = NULL`, export: [] },
    order_issues: { rows: sql`customer_id IN (${CUSTOMERS})`, erase: sql`description = ''`, export: ['order_id', 'category', 'description', 'status', 'created_at'] },
    menu_photo_submissions: { rows: sql`customer_id IN (${CUSTOMERS})`, erase: sql`caption = ''`, export: ['photo_url', 'caption', 'created_at'] },
    claims: {
      rows: sql`LOWER(claimant_email) IN (${EMAIL})`,
      erase: sql`claimant_name = '', claimant_email = '', message = NULL, verification_token_hash = NULL, status = CASE status WHEN 'pending' THEN 'rejected' ELSE status END`,
      export: ['claimant_name', 'claimant_email', 'message', 'status', 'created_at'],
    },
    partner_inquiries: {
      rows: sql`LOWER(contact_email) IN (${EMAIL})`,
      erase: sql`contact_name = '', contact_email = '', notes = ''`,
      export: ['business_name', 'contact_name', 'contact_email', 'notes', 'created_at'],
    },
    couriers: { rows: sql`user_id = ${userId}`, erase: sql`status = 'offline', heading = NULL, speed = NULL, last_ping_at = NULL`, export: [] },
  }
}

export function reviewedBusinesses(userId: number) {
  return executeSql<{ business_id: number }>(sql`
    SELECT DISTINCT business_id FROM business_reviews WHERE is_published = 1 AND customer_id IN (${customersFor(userId)})
  `)
}

export function eraseRows(table: string, { rows, erase }: PersonalTable) {
  const target = sql.ref(table)
  return executeSql(erase === 'delete'
    ? sql`DELETE FROM ${target} WHERE ${rows}`
    : sql`UPDATE ${target} SET ${erase} WHERE ${rows}`)
}

export function exportRows(table: string, { rows, export: columns }: PersonalTable) {
  const selection = sql.join(columns.map(column => sql`${sql.ref(column)}`))
  return executeSql(sql`SELECT ${selection} FROM ${sql.ref(table)} WHERE ${rows}`)
}

/** The uploads an erased account leaves on disk. Read before erasing, because the rows name them. */
export async function personalFiles(userId: number): Promise<string[]> {
  const files = await executeSql<{ path: string | null }>(sql`
    SELECT storage_path AS path FROM review_photos
    WHERE business_review_id IN (SELECT id FROM business_reviews WHERE customer_id IN (${customersFor(userId)}))
    UNION SELECT path FROM order_photos WHERE order_id IN (${ordersFor(userId)})
  `)
  return files.flatMap(file => file.path ? [String(file.path)] : [])
}
