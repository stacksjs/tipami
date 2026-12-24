import { db } from '@stacksjs/database/runtime'
import { recomputeRating } from '../Review/write'

/**
 * Personal data the models do not declare.
 *
 * A model says whose its rows are and what erasure does to them in its `gdpr`
 * trait, and the framework erases and exports from that. What is here is the
 * rest: tables with no model, and rows whose erasure is more than clearing
 * columns. `tests/unit/account-erasure.test.ts` fails when a table that names
 * a person is in neither place nor in `HOLDS_NOTHING_PERSONAL`.
 *
 * Every condition takes the account's id as `?1`.
 */
interface PersonalTable {
  /** Which rows are this account's. */
  rows: string
  /** What erasure does: delete the row, or this SET clause. */
  erase: 'delete' | string
  /** What the person gets when they download their data. Empty for rows that repeat what is exported elsewhere. */
  export: string[]
}

const CUSTOMERS = 'SELECT id FROM customers WHERE user_id = ?1'
const COURIERS = 'SELECT id FROM couriers WHERE user_id = ?1'
const ORDERS = `SELECT id FROM orders WHERE customer_id IN (${CUSTOMERS})`
const GROUPS = `SELECT id FROM group_orders WHERE customer_id IN (${CUSTOMERS})`
/** Only a confirmed address: anybody can sign up with somebody else's. */
const EMAIL = 'SELECT LOWER(email) FROM users WHERE id = ?1 AND email_verified_at IS NOT NULL'

/** In the order they are erased: what points at a row goes before it. */
export const PERSONAL_TABLES: Record<string, PersonalTable> = {
  review_photos: {
    rows: `business_review_id IN (SELECT id FROM business_reviews WHERE customer_id IN (${CUSTOMERS}))`,
    erase: 'delete',
    export: ['url', 'alt', 'created_at'],
  },
  business_reviews: {
    rows: `customer_id IN (${CUSTOMERS})`,
    erase: `title = '', body = '', tags = '', dishes = '', is_published = 0, deleted_at = CURRENT_TIMESTAMP`,
    export: ['rating', 'title', 'body', 'tags', 'dishes', 'created_at'],
  },
  reviews: { rows: `customer_id IN (${CUSTOMERS})`, erase: 'delete', export: ['rating', 'title', 'content', 'created_at'] },
  review_flags: { rows: `customer_id IN (${CUSTOMERS})`, erase: `details = ''`, export: ['reason', 'details', 'created_at'] },
  place_answers: { rows: 'user_id = ?1', erase: `body = '', is_published = 0`, export: ['body', 'created_at'] },
  place_questions: { rows: 'user_id = ?1', erase: `body = '', is_published = 0`, export: ['body', 'created_at'] },
  place_checkins: { rows: 'user_id = ?1', erase: 'delete', export: ['business_id', 'dish_name', 'note', 'created_at'] },
  curated_list_items: {
    rows: 'curated_list_id IN (SELECT id FROM curated_lists WHERE user_id = ?1)',
    erase: 'delete',
    export: ['business_id', 'note', 'recommended_dish'],
  },
  curated_lists: { rows: 'user_id = ?1', erase: 'delete', export: ['title', 'description', 'city', 'created_at'] },
  taster_follows: { rows: '(follower_user_id = ?1 OR followed_user_id = ?1)', erase: 'delete', export: ['follower_user_id', 'followed_user_id', 'created_at'] },
  social_notifications_read: { rows: 'user_id = ?1', erase: 'delete', export: [] },
  push_devices: {
    rows: `(user_id = ?1 OR customer_id IN (${CUSTOMERS}) OR courier_id IN (${COURIERS}))`,
    erase: 'delete',
    export: ['platform', 'locale', 'created_at'],
  },
  table_reservations: {
    rows: `customer_id IN (${CUSTOMERS})`,
    erase: `guest_name = '', guest_phone = '', notes = '', status = CASE status WHEN 'confirmed' THEN 'cancelled' ELSE status END`,
    export: ['business_id', 'guest_name', 'guest_phone', 'party_size', 'reserved_date', 'time_slot', 'notes', 'status'],
  },
  waitlist_entries: {
    rows: `customer_id IN (${CUSTOMERS})`,
    erase: `guest_name = '', contact_phone = '', status = CASE WHEN status IN ('waiting', 'notified') THEN 'cancelled' ELSE status END`,
    export: ['business_id', 'guest_name', 'contact_phone', 'party_size', 'status', 'created_at'],
  },
  group_order_shares: { rows: `group_order_id IN (${GROUPS})`, erase: `member_name = ''`, export: [] },
  group_checkouts: { rows: `group_order_id IN (${GROUPS})`, erase: `checkout = '{}'`, export: [] },
  order_adjustments: { rows: `kind = 'address' AND order_id IN (${ORDERS})`, erase: `payload = '{}'`, export: [] },
  // Both sides of the chat: what a kitchen answers repeats what it was told.
  kitchen_messages: { rows: `order_id IN (${ORDERS})`, erase: `body = ''`, export: ['order_id', 'sender', 'body', 'created_at'] },
  order_idempotency: { rows: `order_id IN (${ORDERS})`, erase: 'receipt = NULL', export: [] },
  order_issues: { rows: `customer_id IN (${CUSTOMERS})`, erase: `description = ''`, export: ['order_id', 'category', 'description', 'status', 'created_at'] },
  menu_photo_submissions: { rows: `customer_id IN (${CUSTOMERS})`, erase: `caption = ''`, export: ['photo_url', 'caption', 'created_at'] },
  claims: {
    rows: `LOWER(claimant_email) IN (${EMAIL})`,
    erase: `claimant_name = '', claimant_email = '', message = NULL, verification_token_hash = NULL, status = CASE status WHEN 'pending' THEN 'rejected' ELSE status END`,
    export: ['claimant_name', 'claimant_email', 'message', 'status', 'created_at'],
  },
  partner_inquiries: {
    rows: `LOWER(contact_email) IN (${EMAIL})`,
    erase: `contact_name = '', contact_email = '', notes = ''`,
    export: ['business_name', 'contact_name', 'contact_email', 'notes', 'created_at'],
  },
  couriers: { rows: 'user_id = ?1', erase: `status = 'offline', heading = NULL, speed = NULL, last_ping_at = NULL`, export: [] },
}

/**
 * Tables with a column that looks personal and is not: they hold ids of rows
 * erased elsewhere, a business's own details, or money records whose customer
 * is a blank name once the account is gone.
 */
export const HOLDS_NOTHING_PERSONAL = new Set([
  'business_connect_accounts',
  'businesses',
  'campaigns',
  'checkout_attempts',
  'courier_markets',
  'courier_ratings',
  'courier_transfers',
  'delivery_assignment_releases',
  'delivery_cancellations',
  'delivery_offers',
  'delivery_retries',
  'delivery_routes',
  'dine_share_refunds',
  'dine_tab_shares',
  'handover_recoveries',
  'listing_merges',
  'loyalty_cards',
  'loyalty_points',
  'loyalty_stamps',
  'membership_passes',
  'order_issue_reimbursements',
  'order_referrals',
  'payment_reversals',
  'print_devices',
  'promo_redemptions',
  // The number is what keeps an opted-out phone from being texted again.
  'sms_opt_outs',
  'store_credits',
  'surplus_reservation_details',
  'surplus_reservations',
])

/** Erase what the models do not declare. Runs inside the account's erasure, before its own rows go. */
export async function erasePersonalTables(userId: number): Promise<void> {
  const reviewed = await db.unsafe(
    `SELECT DISTINCT business_id FROM business_reviews WHERE is_published = 1 AND customer_id IN (${CUSTOMERS})`,
    [userId],
  ).execute() as unknown as Array<{ business_id: number }>

  for (const [table, { rows, erase }] of Object.entries(PERSONAL_TABLES))
    await db.unsafe(erase === 'delete' ? `DELETE FROM ${table} WHERE ${rows}` : `UPDATE ${table} SET ${erase} WHERE ${rows}`, [userId]).execute()

  for (const { business_id } of reviewed)
    await recomputeRating(Number(business_id))
}

/** What the models do not declare, for the person's own copy of their data. */
export async function exportPersonalTables(userId: number): Promise<Record<string, unknown[]>> {
  const found: Record<string, unknown[]> = {}
  for (const [table, { rows, export: columns }] of Object.entries(PERSONAL_TABLES)) {
    if (columns.length === 0)
      continue
    const mine = await db.unsafe(`SELECT ${columns.join(', ')} FROM ${table} WHERE ${rows}`, [userId]).execute() as unknown as unknown[]
    if (mine.length > 0)
      found[table] = mine
  }
  return found
}

/** The uploads an erased account leaves on disk. Read before erasing, because the rows name them. */
export async function personalFiles(userId: number): Promise<string[]> {
  const files = await db.unsafe(`
    SELECT storage_path AS path FROM review_photos
    WHERE business_review_id IN (SELECT id FROM business_reviews WHERE customer_id IN (${CUSTOMERS}))
    UNION SELECT path FROM order_photos WHERE order_id IN (${ORDERS})
  `, [userId]).execute() as unknown as Array<{ path: string | null }>
  return files.flatMap(file => file.path ? [String(file.path)] : [])
}
