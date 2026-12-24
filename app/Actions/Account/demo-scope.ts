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
 *     which no real person can receive mail at. Those it may read and reject;
 *     approving one changes a listing, so that also needs the listing to be
 *     the demo's (`mayApproveClaim`). Anybody can file a claim under such an
 *     address, and against any real place.
 *
 * And when this deployment takes real payments, nothing that moves money at
 * all: a payout, a refund or a transfer there is real whatever it belongs to.
 *
 * Checked server-side by every operations route the role reaches: the lists
 * and details it reads (`demoOnly`, `mayActOn`) and everything that decides a
 * claim, records a payout, cancels or retries a delivery, settles or rechecks
 * a refund or transfer, curates a listing or moderates a review (`mayActOn`).
 * Hiding a button is not a boundary.
 */

const DEMO_BUSINESS_SLUGS = new Set(ALL_BUSINESSES.filter(business => business.partner).map(business => business.slug))

/** Domains no real mailbox can be on. */
const RESERVED_MAIL = /@(?:[^@\s]+\.)?(?:test|invalid|localhost|example)$|@(?:[^@\s]+\.)?example\.(?:com|net|org)$/i

/** Whether this viewer runs operations only as the public demo operator. */
export function confinedToDemo(viewer: Viewer | null): boolean {
  return Boolean(viewer?.roles.includes('demo-operator') && !viewer.roles.includes('admin'))
}

function isDemoBusinessSlug(slug: unknown): boolean {
  return typeof slug === 'string' && DEMO_BUSINESS_SLUGS.has(slug)
}

export function isReservedAddress(email: unknown): boolean {
  return typeof email === 'string' && RESERVED_MAIL.test(email.trim())
}

/*
 * What "the demo's" means for each kind of row, resolved in batches so a list
 * of a hundred rows costs a few queries rather than a hundred.
 *
 * Most rows belong to a business: an order, a delivery stop or cancellation,
 * a support claim, a group order, a review and the reports about it, a dine-in
 * refund, a courier route (through every order it carries). Those are demo
 * rows when every business they reach is one the seed invented. Couriers and
 * claims belong to a person instead, and are demo rows when that person's
 * address is one nobody real can hold.
 *
 * The verdict for an id is true or false for a row that exists and missing
 * for one that does not: a missing target is the caller's own "not found",
 * not a refusal. LEFT JOINs keep a row whose parent has gone, so it reads as
 * "not the demo's" rather than as missing.
 */

export type DemoRef =
  | { claim: number }
  | { business: number }
  | { courier: number }
  | { order: number }
  | { stop: number }
  | { cancellation: number }
  | { issue: number }
  | { group: number }
  | { review: number }
  | { flag: number }
  | { dineRefund: number }
  | { reversal: number }
  | { route: number }
  | { listing: string }

type IdKind = 'claim' | 'business' | 'courier' | 'order' | 'stop' | 'cancellation' | 'issue' | 'group' | 'review' | 'flag' | 'dineRefund' | 'reversal' | 'route'

/** For each kind owned by a business: `id` and the `business` it reaches. */
const BUSINESS_OF: Record<Exclude<IdKind, 'claim' | 'courier'>, string> = {
  business: 'SELECT id, id AS business FROM businesses WHERE id IN',
  order: 'SELECT id, business_id AS business FROM orders WHERE id IN',
  stop: 'SELECT stop.id, orders.business_id AS business FROM delivery_stops AS stop LEFT JOIN orders ON orders.id = stop.order_id WHERE stop.id IN',
  cancellation: 'SELECT cancellation.id, orders.business_id AS business FROM delivery_cancellations AS cancellation LEFT JOIN orders ON orders.id = cancellation.order_id WHERE cancellation.id IN',
  issue: 'SELECT issue.id, orders.business_id AS business FROM order_issues AS issue LEFT JOIN orders ON orders.id = issue.order_id WHERE issue.id IN',
  group: 'SELECT id, business_id AS business FROM group_orders WHERE id IN',
  review: 'SELECT id, business_id AS business FROM business_reviews WHERE id IN',
  flag: 'SELECT flag.id, review.business_id AS business FROM review_flags AS flag LEFT JOIN business_reviews AS review ON review.id = flag.business_review_id WHERE flag.id IN',
  dineRefund: `SELECT refund.id, tabs.business_id AS business FROM dine_share_refunds AS refund
    LEFT JOIN dine_tab_shares AS share ON share.id = refund.dine_tab_share_id
    LEFT JOIN tabs ON tabs.id = share.tab_id WHERE refund.id IN`,
  reversal: `SELECT reversal.id, COALESCE(orders.business_id, tabs.business_id) AS business FROM payment_reversals AS reversal
    LEFT JOIN orders ON orders.id = reversal.order_id
    LEFT JOIN dine_tab_shares AS share ON share.id = reversal.dine_tab_share_id
    LEFT JOIN tabs ON tabs.id = share.tab_id WHERE reversal.id IN`,
  // A route is the demo's only if every order on it is; one with no stops is nobody's.
  route: `SELECT route.id, orders.business_id AS business FROM delivery_routes AS route
    LEFT JOIN delivery_stops AS stop ON stop.delivery_route_id = route.id
    LEFT JOIN orders ON orders.id = stop.order_id WHERE route.id IN`,
}

/** A courier is a person: theirs is a seeded account when its address is one the seed hands out. */
const SEEDED_ACCOUNT = /@tipami\.test$/i

const BATCH = 500

async function rowsFor<T>(sql: string, ids: number[]): Promise<T[]> {
  const rows: T[] = []
  for (let index = 0; index < ids.length; index += BATCH) {
    const batch = ids.slice(index, index + BATCH)
    rows.push(...await db.unsafe(`${sql} (${batch.map(() => '?').join(', ')})`, batch).execute() as T[])
  }
  return rows
}

/** Which of these business ids are ones the seed invented. */
async function demoBusinesses(ids: number[]): Promise<Set<number>> {
  const rows = await rowsFor<{ id: number, slug: string }>('SELECT id, slug FROM businesses WHERE id IN', ids)
  return new Set(rows.filter(row => isDemoBusinessSlug(row.slug)).map(row => Number(row.id)))
}

/** true or false for each id that exists; absent for one that does not. */
async function verdicts(kind: IdKind, ids: number[]): Promise<Map<number, boolean>> {
  const unique = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))]
  const verdict = new Map<number, boolean>()
  if (!unique.length)
    return verdict

  if (kind === 'courier') {
    const rows = await rowsFor<{ id: number, email: string | null }>(
      'SELECT couriers.id, users.email FROM couriers LEFT JOIN users ON users.id = couriers.user_id WHERE couriers.id IN',
      unique,
    )
    for (const row of rows)
      verdict.set(Number(row.id), typeof row.email === 'string' && SEEDED_ACCOUNT.test(row.email.trim()))
    return verdict
  }

  if (kind === 'claim') {
    const rows = await rowsFor<{ id: number, claimant_email: string }>('SELECT id, claimant_email FROM claims WHERE id IN', unique)
    for (const row of rows)
      verdict.set(Number(row.id), isReservedAddress(row.claimant_email))
    return verdict
  }

  const rows = await rowsFor<{ id: number, business: number | null }>(BUSINESS_OF[kind], unique)
  const demo = await demoBusinesses([...new Set(rows.map(row => Number(row.business)).filter(id => id > 0))])
  for (const row of rows) {
    const id = Number(row.id)
    verdict.set(id, (verdict.get(id) ?? true) && row.business != null && demo.has(Number(row.business)))
  }
  return verdict
}

/** A reference's kind and the id (or, for a listing, the slug) it names. */
function refParts(ref: DemoRef): [IdKind | 'listing', number | string] {
  const kind = Object.keys(ref).find(key => key !== 'money') as IdKind | 'listing'
  return [kind, (ref as Record<string, number | string>)[kind] ?? 0]
}

/** Whether one target is the demo's: true, false, or null when it does not exist. */
async function targetIsDemo(ref: DemoRef): Promise<boolean | null> {
  if ('listing' in ref) {
    const row = await db.selectFrom('businesses').where('slug', '=', String(ref.listing)).select(['slug']).executeTakeFirst() as { slug: string } | undefined
    return row ? isDemoBusinessSlug(row.slug) : null
  }
  const [kind, value] = refParts(ref)
  const id = Number(value)
  return (await verdicts(kind as IdKind, [id])).get(id) ?? null
}

/** A target, and whether acting on it moves money. */
export type DemoTarget = DemoRef & { money?: boolean }

/**
 * Whether this viewer may act on, or read, that target. Anybody not confined
 * to the demo may (their own permission checks still apply); the demo
 * operator only on demo data, and never on money while payments are live.
 * A null target is one that is nobody's demo data at all (the platform's own
 * statement, say), which the demo operator may not reach.
 */
export async function mayActOn(viewer: Viewer | null, target: DemoTarget | null): Promise<boolean> {
  if (!confinedToDemo(viewer))
    return true
  if (!target)
    return false
  if (target.money && stripeMode() === 'live')
    return false
  return await targetIsDemo(target) !== false
}

/**
 * Whether this viewer may approve that claim. Approving hides the listing,
 * rewrites its contact details or hands it to the claimant, and a claim for a
 * place not listed yet publishes a new one. The claimant's address says
 * nothing about whose listing that is, so the demo operator approves only
 * claims on a business the seed invented. A claim that does not exist is the
 * caller's own "not found".
 */
export async function mayApproveClaim(viewer: Viewer | null, claimId: number): Promise<boolean> {
  if (!confinedToDemo(viewer))
    return true
  const claim = await db.selectFrom('claims').where('id', '=', claimId).select(['business_id'])
    .executeTakeFirst() as { business_id: number | null } | undefined
  if (!claim)
    return true
  return claim.business_id != null && await targetIsDemo({ business: Number(claim.business_id) }) === true
}

/**
 * Whether this viewer may read the platform's own payment account. It is the
 * demo's while payments are in test mode and the business's real money when
 * they are live.
 */
export function maySeePlatformMoney(viewer: Viewer | null): boolean {
  return !confinedToDemo(viewer) || stripeMode() !== 'live'
}

/** The demo row behind a ledger party: a business or a courier, never the platform or the tax pile. */
export function partyRef(partyType: string, partyId: number): DemoRef | null {
  if (partyType === 'business')
    return { business: partyId }
  if (partyType === 'courier' && partyId > 0)
    return { courier: partyId }
  return null
}

/**
 * The rows of a list this viewer may see: all of them for anybody not
 * confined to the demo, only the demo's own for the demo operator. A row
 * whose `refOf` is null is nobody's demo data and is left out for it.
 */
export async function demoOnly<T>(viewer: Viewer | null, rows: T[], refOf: (row: T) => DemoRef | null): Promise<T[]> {
  if (!confinedToDemo(viewer) || !rows.length)
    return rows

  const refs = rows.map(refOf)
  const byKind = new Map<IdKind | 'listing', Array<number | string>>()
  for (const ref of refs) {
    if (!ref)
      continue
    const [kind, id] = refParts(ref)
    const ids = byKind.get(kind) ?? []
    ids.push(id)
    byKind.set(kind, ids)
  }

  const resolved = new Map<IdKind | 'listing', Map<number | string, boolean>>()
  for (const [kind, ids] of byKind) {
    resolved.set(kind, kind === 'listing'
      ? new Map(ids.map(slug => [slug, isDemoBusinessSlug(slug)]))
      : await verdicts(kind, ids.map(Number)) as Map<number | string, boolean>)
  }

  return rows.filter((_, index) => {
    const ref = refs[index]
    if (!ref)
      return false
    const [kind, id] = refParts(ref)
    return resolved.get(kind)?.get(kind === 'listing' ? id : Number(id)) === true
  })
}

/** For a confined viewer, the slugs of the demo's listings; null for anybody else. */
export function demoListingSlugs(viewer: Viewer | null): string[] | null {
  return confinedToDemo(viewer) ? [...DEMO_BUSINESS_SLUGS] : null
}

/** For a confined viewer, the ids of the demo's businesses; null for anybody else. */
export async function demoBusinessIds(viewer: Viewer | null): Promise<Set<number> | null> {
  if (!confinedToDemo(viewer))
    return null
  const slugs = [...DEMO_BUSINESS_SLUGS]
  const rows: Array<{ id: number }> = []
  for (let index = 0; index < slugs.length; index += BATCH) {
    const batch = slugs.slice(index, index + BATCH)
    rows.push(...await db.selectFrom('businesses').where('slug', 'in', batch).select(['id']).execute() as Array<{ id: number }>)
  }
  return new Set(rows.map(row => Number(row.id)))
}

/** For a confined viewer, the ids of the seeded couriers; null for anybody else. */
export async function demoCourierIds(viewer: Viewer | null): Promise<Set<number> | null> {
  if (!confinedToDemo(viewer))
    return null
  // LIKE is case-insensitive for ASCII, as SEEDED_ACCOUNT is.
  const rows = await db.unsafe(
    "SELECT couriers.id FROM couriers JOIN users ON users.id = couriers.user_id WHERE users.email LIKE '%@tipami.test'",
  ).execute() as Array<{ id: number }>
  return new Set(rows.map(row => Number(row.id)))
}
