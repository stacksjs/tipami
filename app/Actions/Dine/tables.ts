import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { toSvg } from 'ts-qr-codes'

/**
 * Tables, their codes, and the tab a code opens.
 *
 * The code on the table encodes a URL carrying a token, not a table id. An id
 * is guessable, and a guessable code lets anyone open a tab on table 7 from the
 * pavement. Rotating the token reprints the code and invalidates every
 * photograph of the old one, which is the only remedy when a code walks off.
 */

export interface TableCode {
  id: number
  label: string
  seats: number
  url: string
  /** Inline SVG, ready to drop into a page or a print sheet. */
  svg: string
}

/**
 * A table's QR code as SVG.
 *
 * SVG rather than PNG because ts-qr-codes has no raster path, and because a
 * code that will be printed on a table tent should not be a bitmap anyway.
 * Error correction is left at the library's default; there is no logo here to
 * punch a hole in the middle.
 */
export function tableCodeSvg(url: string, size = 240): string {
  return toSvg(url, {
    size,
    margin: 2,
    title: 'Scan to see the menu and order',
  })
}

export async function tableCodesFor(businessSlug: string, origin: string): Promise<TableCode[] | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!business)
    return null

  const tables = await db.selectFrom('tables')
    .where('business_id', '=', Number(business.id))
    .where('is_active', '=', 1)
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  return tables.map((table) => {
    const url = `${origin}/t/${encodeURIComponent(String(table.qr_token))}`

    return {
      id: Number(table.id),
      label: String(table.label),
      seats: Number(table.seats ?? 2),
      url,
      svg: tableCodeSvg(url),
    }
  })
}

export interface TableSession {
  table: { id: number, label: string, seats: number, zone?: string }
  business: { id: number, slug: string, name: string, currency: string }
  tab: { id: number, status: string, totalCents: number, paidCents: number, splitMode: string }
  rounds: Array<{
    orderId: number
    placedAt: unknown
    status: string
    totalCents: number
    items: Array<{ id: number, name: string, quantity: number, priceCents: number, modifiers: string[] }>
  }>
}

/**
 * Who may reach a tab.
 *
 * The printed code is permanent and photographable, so on its own it only
 * ever *opens* a tab. Everything else (reading the tab, ordering on it,
 * freezing the bill, choosing the split, paying a share) also needs that
 * tab's join secret:
 *
 *   - The first scan at a table with no tab in progress opens one and hands
 *     that scanner a fresh secret (an httpOnly cookie on the web, the response
 *     body for the native app, which keeps it in secure storage).
 *   - Everybody else at the table joins through the invite the first scanner
 *     shares (`/t/<code>#join=<secret>`, a link or the QR on their screen).
 *     Scanning the printed code while a tab is in progress without the secret
 *     is refused (`tab_private`): the party is at the table and can share it,
 *     and a photo of the code taken last week cannot.
 *   - A new tab gets a new secret, so whatever a previous party held reaches
 *     nothing at the next one.
 *   - A tab somebody opened and never ordered on stops blocking the table
 *     after `IDLE_EMPTY_TAB_MS`, or when staff close it from the manage
 *     screen; the next scan then opens a fresh tab.
 */
export const TAB_SECRET_COOKIE = 'tipami_tab'
export const IDLE_EMPTY_TAB_MS = 30 * 60 * 1000

export function hashTabSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function cleanSecret(secret: string | null | undefined): string {
  const value = String(secret ?? '').trim()
  return /^[\w-]{20,100}$/.test(value) ? value : ''
}

/** The `tipami_tab` cookie value: which tab, and its secret. */
export function tabSecretCookie(tabId: number, secret: string): string {
  return `${tabId}.${secret}`
}

/** Read a secret for `tabId` from the cookie value, if it is that tab's. */
export function secretFromCookie(cookie: string | null | undefined, tabId?: number): string {
  const match = /^(\d+)\.([\w-]{20,100})$/.exec(String(cookie ?? ''))
  if (!match || (tabId !== undefined && Number(match[1]) !== tabId))
    return ''
  return match[2]!
}

function secretMatches(tab: Record<string, unknown>, secret: string): boolean {
  const clean = cleanSecret(secret)
  const stored = String(tab.join_secret_hash ?? '')
  if (!clean || !stored)
    return false
  const given = Buffer.from(hashTabSecret(clean), 'hex')
  const expected = Buffer.from(stored, 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// Opening a saved basket must never open a new tab. Return only the
// printed code for an active party, never the join secret or its hash.
export async function openCartTable(id: number, secret: string) {
  if (!Number.isSafeInteger(id) || id < 1 || !cleanSecret(secret))
    return null

  const row = await db.selectFrom('tabs')
    .innerJoin('tables', 'tables.id', '=', 'tabs.table_id')
    .innerJoin('businesses', 'businesses.id', '=', 'tabs.business_id')
    .where('tabs.id', '=', id)
    .where('tabs.status', '=', 'open')
    .where('tables.is_active', '=', 1)
    .where('businesses.offers_dine_in', '=', 1)
    .where('businesses.deleted_at', 'is', null)
    .select(['tabs.join_secret_hash', 'tabs.business_id', 'tables.business_id as table_business', 'tables.qr_token', 'businesses.slug'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!row || row.business_id !== row.table_business || !row.qr_token || !secretMatches(row, secret))
    return null

  return { id, slug: String(row.slug), code: String(row.qr_token) }
}

async function tableForCode(token: string): Promise<Record<string, unknown> | undefined> {
  if (!token)
    return undefined

  return await db.selectFrom('tables')
    .where('qr_token', '=', token)
    .where('is_active', '=', 1)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
}

/**
 * The table and tab behind a dine-in request, when the caller holds the tab's
 * join secret. Ordering, the bill and payment all ask here.
 */
export async function tableTabForCode(
  token: string,
  tabId: number,
  secret: string,
  statuses: Array<'open' | 'awaiting_payment' | 'closed'> = ['open'],
): Promise<{ tableId: number, businessId: number, seats: number } | null> {
  if (!Number.isSafeInteger(tabId) || tabId < 1)
    return null

  const table = await tableForCode(token)
  if (!table)
    return null

  const tab = await db.selectFrom('tabs')
    .where('id', '=', tabId)
    .where('table_id', '=', Number(table.id))
    .where('business_id', '=', Number(table.business_id))
    .where('status', 'in', statuses)
    .select(['id', 'join_secret_hash'])
    .executeTakeFirst() as Record<string, unknown> | undefined

  return tab && secretMatches(tab, secret)
    ? { tableId: Number(table.id), businessId: Number(table.business_id), seats: Number(table.seats ?? 2) }
    : null
}

export type TableSessionResult
  = | { ok: true, session: TableSession, joinSecret: string | null }
    | { ok: false, reason: 'table_not_found' | 'tab_private' }

/**
 * Resolve a scanned code into a table and its tab.
 *
 * With no tab in progress the scan opens one, because asking somebody to press
 * "start a tab" after they have already scanned is a step that exists only in
 * the data model. With one in progress the caller must hold its secret (see
 * above). `joinSecret` is the secret the caller now holds: freshly issued for
 * a new tab, or the one they presented; null only for a receipt read by
 * reference without it.
 */
export async function sessionForToken(token: string, options: { secret?: string, billReference?: string } = {}): Promise<TableSessionResult> {
  const { billReference } = options
  const secret = cleanSecret(options.secret)
  if (billReference !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(billReference))
    return { ok: false, reason: 'table_not_found' }

  const context = await db.transaction(async () => {
    const table = await tableForCode(token)

    if (!table)
      return { ok: false, reason: 'table_not_found' } as const

    const business = await db.selectFrom('businesses')
      .where('id', '=', Number(table.business_id))
      .where('deleted_at', 'is', null)
      .where('is_partner', '=', 1)
      .where('offers_dine_in', '=', 1)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    if (!business)
      return { ok: false, reason: 'table_not_found' } as const

    // A receipt can outlive the party: its bill reference (the tab's own uuid,
    // only ever shown to its members) reads that settled bill and nothing else.
    if (billReference !== undefined) {
      const tab = await db.selectFrom('tabs')
        .where('table_id', '=', Number(table.id))
        .where('business_id', '=', Number(business.id))
        .where('uuid', '=', billReference)
        .where('status', 'in', ['awaiting_payment', 'closed'])
        .selectAll()
        .executeTakeFirst() as Record<string, unknown> | undefined
      return tab
        ? { ok: true, table, business, tab, joinSecret: secretMatches(tab, secret) ? secret : null } as const
        : { ok: false, reason: 'table_not_found' } as const
    }

    let current = await db.selectFrom('tabs')
      .where('table_id', '=', Number(table.id))
      .where('status', 'in', ['open', 'awaiting_payment'])
      .orderBy('id', 'desc')
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    if (current && secretMatches(current, secret))
      return { ok: true, table, business, tab: current, joinSecret: secret } as const

    if (current && await idleEmptyTab(current)) {
      const now = new Date().toISOString()
      await db.updateTable('tabs')
        .set({ status: 'abandoned', closed_at: now, updated_at: now } as never)
        .where('id', '=', Number(current.id))
        .where('status', '=', 'open')
        .execute()
      current = undefined
    }

    if (current)
      return { ok: false, reason: 'tab_private' } as const

    const uuid = crypto.randomUUID()
    const issued = randomBytes(32).toString('base64url')

    await db.insertInto('tabs').values({
      uuid,
      business_id: Number(business.id),
      table_id: Number(table.id),
      status: 'open',
      split_mode: 'by_item',
      party_size: Number(table.seats ?? 2),
      opened_at: new Date().toISOString(),
      total_cents: 0,
      paid_cents: 0,
      join_secret_hash: hashTabSecret(issued),
    } as never).executeTakeFirst()

    current = await db.selectFrom('tabs').where('uuid', '=', uuid).selectAll().executeTakeFirst() as Record<string, unknown>
    return { ok: true, table, business, tab: current, joinSecret: issued } as const
  }, sqliteWriteOptions())

  if (!context.ok)
    return context

  return { ok: true, session: await describeSession(context.table, context.business, context.tab), joinSecret: context.joinSecret }
}

/** Opened, never ordered on, and left: it no longer holds the table. */
async function idleEmptyTab(tab: Record<string, unknown>): Promise<boolean> {
  if (String(tab.status) !== 'open')
    return false
  const openedAt = parseSqlDateTime(tab.opened_at ?? tab.created_at)?.valueOf()
  if (openedAt !== undefined && Date.now() - openedAt < IDLE_EMPTY_TAB_MS)
    return false
  const activity = await db.selectFrom('orders').where('tab_id', '=', Number(tab.id)).select(['id']).executeTakeFirst()
  return !activity
}

async function describeSession(table: Record<string, unknown>, business: Record<string, unknown>, tab: Record<string, unknown>): Promise<TableSession> {
  const market = await db.selectFrom('markets')
    .where('id', '=', Number(business.market_id))
    .select(['currency'])
    .executeTakeFirst() as { currency?: string } | undefined

  const orders = await db.selectFrom('orders')
    .where('tab_id', '=', Number(tab.id))
    .where('status', 'not in', ['CANCELLED', 'REFUNDED'])
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  // Three queries for the whole tab, however many rounds it has. A line shows
  // what was ordered and what it cost then: the menu may have been renamed,
  // repriced or archived since, and the bill must not change with it.
  const orderIds = orders.map(order => Number(order.id))
  const items = orderIds.length === 0
    ? []
    : await db.selectFrom('order_items')
        .leftJoin('products', 'products.id', '=', 'order_items.product_id')
        .where('order_items.order_id', 'in', orderIds)
        .orderBy('order_items.id', 'asc')
        .select(['order_items.id', 'order_items.order_id', 'order_items.quantity', 'order_items.price', 'order_items.product_name', 'products.name as catalog_name'])
        .execute() as Array<{ id: number, order_id: number, quantity: number | null, price: number | null, product_name: string | null, catalog_name: string | null }>
  const itemIds = items.map(item => Number(item.id))
  const modifiers = itemIds.length === 0
    ? []
    : await db.selectFrom('order_item_modifiers')
        .where('order_item_id', 'in', itemIds)
        .orderBy('id', 'asc')
        .select(['order_item_id', 'name'])
        .execute() as Array<{ order_item_id: number, name: string }>

  const modifiersByItem = new Map<number, string[]>()
  for (const modifier of modifiers) {
    const list = modifiersByItem.get(Number(modifier.order_item_id)) ?? []
    list.push(String(modifier.name))
    modifiersByItem.set(Number(modifier.order_item_id), list)
  }
  const linesByOrder = new Map<number, TableSession['rounds'][number]['items']>()
  for (const item of items) {
    const lines = linesByOrder.get(Number(item.order_id)) ?? []
    lines.push({
      id: Number(item.id),
      name: String(item.product_name || item.catalog_name || 'Item'),
      quantity: Number(item.quantity ?? 1),
      priceCents: Number(item.price ?? 0),
      modifiers: modifiersByItem.get(Number(item.id)) ?? [],
    })
    linesByOrder.set(Number(item.order_id), lines)
  }

  const rounds = orders.map(order => ({
    orderId: Number(order.id),
    placedAt: order.created_at ?? null,
    status: String(order.status),
    totalCents: Number(order.total_amount ?? 0),
    items: linesByOrder.get(Number(order.id)) ?? [],
  }))

  return {
    table: { id: Number(table.id), label: String(table.label), seats: Number(table.seats ?? 2), zone: String(table.zone ?? '') },
    business: {
      id: Number(business.id),
      slug: String(business.slug),
      name: String(business.name),
      currency: String(market?.currency ?? 'usd'),
    },
    tab: {
      id: Number(tab.id),
      status: String(tab.status),
      totalCents: rounds.reduce((sum, round) => sum + round.totalCents, 0),
      paidCents: Number(tab.paid_cents ?? 0),
      splitMode: String(tab.split_mode ?? 'by_item'),
    },
    rounds,
  }
}
