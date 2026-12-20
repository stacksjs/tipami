import { db } from '@stacksjs/database'
import { ALL_BUSINESSES } from '../../../database/data/businesses'
import { stripeMode } from '../Payment/stripe-mode'
import type { Viewer } from './access'

/**
 * What the public demo operator may touch.
 *
 * The demo publishes an operator account so anybody can try the marketplace
 * screens. Its role carries the operations verbs, but the people behind a real
 * claim, a real business's money or a real buyer's order never agreed to be
 * part of anybody's demonstration. So a viewer whose only operator role is
 * `demo-operator` acts on demo data alone:
 *
 *   - **businesses** the seed invented (`partner` rows in database/data), which
 *     no real person can claim;
 *   - **orders** at those businesses;
 *   - **couriers** whose account is a seeded one (an `@tipami.test` address);
 *   - **claims** whose claimant address is on a reserved domain (RFC 2606/6761),
 *     which no real person can receive mail at.
 *
 * And when this deployment takes real payments, nothing that moves money at
 * all: a payout, a refund or a transfer there is real whatever it belongs to.
 *
 * Checked server-side by every action and route that decides a claim, records
 * a payout, cancels a delivery or settles a refund; hiding a button is not a
 * boundary.
 */

const DEMO_BUSINESS_SLUGS = new Set(ALL_BUSINESSES.filter(business => business.partner).map(business => business.slug))

/** Domains no real mailbox can be on. */
const RESERVED_MAIL = /@(?:[^@\s]+\.)?(?:test|invalid|localhost|example)$|@(?:[^@\s]+\.)?example\.(?:com|net|org)$/i

/** Whether this viewer runs operations only as the public demo operator. */
export function confinedToDemo(viewer: Viewer | null): boolean {
  return Boolean(viewer?.roles.includes('demo-operator') && !viewer.roles.includes('admin'))
}

export function isDemoBusinessSlug(slug: unknown): boolean {
  return typeof slug === 'string' && DEMO_BUSINESS_SLUGS.has(slug)
}

export function isReservedAddress(email: unknown): boolean {
  return typeof email === 'string' && RESERVED_MAIL.test(email.trim())
}

/*
 * Each answers true or false for a row that exists, and null for one that
 * does not: a missing target is the action's own "not found", not a refusal.
 */

async function businessIsDemo(businessId: unknown): Promise<boolean | null> {
  const row = await db.selectFrom('businesses').where('id', '=', Number(businessId)).select(['slug']).executeTakeFirst() as { slug: string } | undefined
  return row ? isDemoBusinessSlug(row.slug) : null
}

async function orderIsDemo(orderId: unknown): Promise<boolean | null> {
  const row = await db.selectFrom('orders').where('id', '=', Number(orderId)).select(['business_id']).executeTakeFirst() as { business_id: number } | undefined
  return row ? await businessIsDemo(row.business_id) === true : null
}

async function courierIsDemo(courierId: unknown): Promise<boolean | null> {
  const [row] = await db.unsafe(
    'SELECT users.email FROM couriers LEFT JOIN users ON users.id = couriers.user_id WHERE couriers.id = ? LIMIT 1',
    [Number(courierId)],
  ).execute() as Array<{ email: string | null }>
  return row ? typeof row.email === 'string' && row.email.toLowerCase().endsWith('@tipami.test') : null
}

async function claimIsDemo(claimId: unknown): Promise<boolean | null> {
  const row = await db.selectFrom('claims').where('id', '=', Number(claimId)).select(['claimant_email']).executeTakeFirst() as { claimant_email: string } | undefined
  return row ? isReservedAddress(row.claimant_email) : null
}

async function orderOf(table: 'delivery_stops' | 'delivery_cancellations' | 'order_issues', id: number): Promise<boolean | null> {
  const [row] = await db.unsafe(`SELECT order_id FROM ${table} WHERE id = ? LIMIT 1`, [Number(id)]).execute() as Array<{ order_id: number }>
  return row ? await orderIsDemo(row.order_id) === true : null
}

export type DemoTarget =
  | { claim: number }
  | { business: number, money?: boolean }
  | { courier: number, money?: boolean }
  | { order: number, money?: boolean }
  | { stop: number, money?: boolean }
  | { cancellation: number, money?: boolean }
  | { issue: number, money?: boolean }

async function targetIsDemo(target: DemoTarget): Promise<boolean | null> {
  if ('claim' in target)
    return await claimIsDemo(target.claim)
  if ('business' in target)
    return await businessIsDemo(target.business)
  if ('courier' in target)
    return await courierIsDemo(target.courier)
  if ('order' in target)
    return await orderIsDemo(target.order)
  if ('stop' in target)
    return await orderOf('delivery_stops', target.stop)
  if ('cancellation' in target)
    return await orderOf('delivery_cancellations', target.cancellation)
  return await orderOf('order_issues', target.issue)
}

/**
 * Whether this viewer may act on that target. Anybody not confined to the
 * demo may (their own permission checks still apply); the demo operator only
 * on demo data, and never on money while payments are live.
 */
export async function mayActOn(viewer: Viewer | null, target: DemoTarget): Promise<boolean> {
  if (!confinedToDemo(viewer))
    return true
  if ('money' in target && target.money && stripeMode() === 'live')
    return false
  return await targetIsDemo(target) !== false
}
