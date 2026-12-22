import type { OrderRequestLine } from './place'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database'
import { sandboxKeys } from '../Payment/sandbox'
import { t } from '../Locale/translate'
import { lineModifierIds, lineQuantity, MAX_LINE_QUANTITY } from './order-limits'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * One order that several people fill.
 *
 * Somebody starts it on a restaurant's page and shares its link. Everybody
 * who opens the link adds what they want under their own name, and the person
 * who started it checks out once for all of it.
 *
 * Two things here are the security model and not housekeeping. A member can
 * change their own lines and nobody else's, so a guest cannot empty the
 * host's basket or put forty lobsters under a colleague's name. And when the
 * order is placed, its lines are read from these rows by `groupOrderLines`,
 * never from what the host's browser says the others chose: the request names
 * the group, and the server says what is in it. Prices are not stored at all.
 * The figures a group's page shows are worked out from the menu as it stands,
 * and the order is priced by the same code as any other order.
 */

/** How many people may add to one group, and how many lines it may hold. A kitchen has to be able to bag it. */
export const GROUP_MEMBER_LIMIT = 20
export const GROUP_LINE_LIMIT = 60

/** How long a group that was never ordered stays open. A lunch order is not still being decided tomorrow. */
export const GROUP_LIFETIME_MS = 24 * 60 * 60 * 1000

const NAME_LIMIT = 40

/**
 * How often one member may change their part of a group.
 *
 * Counted per member and not per address, because a group order is a whole
 * office behind one connection: a limit by address would stop the twentieth
 * colleague for what the first nineteen did. A basket changes a tap at a
 * time, so the ceiling is generous, and it is still a ceiling.
 */
const WRITES_PER_MINUTE = 60
const recentWrites = new Map<string, number[]>()

function paced(groupId: number, key: string, now: number): boolean {
  const id = `${groupId}:${key}`
  const recent = (recentWrites.get(id) ?? []).filter(at => now - at < 60_000)
  if (recent.length >= WRITES_PER_MINUTE) {
    recentWrites.set(id, recent)
    return false
  }

  recent.push(now)
  recentWrites.delete(id)
  recentWrites.set(id, recent)
  // Forget the quiet ones first, then enforce a hard cap by oldest entry so
  // burst traffic with unique keys cannot grow memory unboundedly.
  if (recentWrites.size > 5000) {
    for (const [entry, times] of recentWrites) {
      if (times.every(at => now - at >= 60_000))
        recentWrites.delete(entry)
    }
    while (recentWrites.size > 5000) {
      const oldestKey = recentWrites.keys().next().value
      if (oldestKey === undefined)
        break
      recentWrites.delete(oldestKey)
    }
  }
  return true
}
const CODE_PATTERN = /^[a-z0-9]{20,40}$/

export interface GroupViewer {
  visitorToken: unknown
  userId: number | null
}

export interface GroupLineView {
  id: number
  productId: number
  name: string
  quantity: number
  modifierIds: number[]
  labels: string[]
  notes: string
  /** One of them, options included, at today's menu price. For reading, never for charging. */
  unitCents: number
  lineCents: number
}

export interface GroupMemberView {
  name: string
  /** Whether these are the lines of whoever is asking. */
  mine: boolean
  /** Whether this is the person who started the group. */
  host: boolean
  lines: GroupLineView[]
  subtotalCents: number
}

export interface GroupView {
  code: string
  /** 'expired' means the invitation or the scheduled preparation window has closed. */
  status: 'open' | 'locked' | 'ordered' | 'cancelled' | 'expired'
  hostName: string
  isHost: boolean
  split: boolean
  splitAvailable: boolean
  /** The name this viewer's lines carry, or empty when they have none yet. */
  myName: string
  business: { slug: string, name: string, currency: string }
  expiresAt: string
  members: GroupMemberView[]
  memberCount: number
  lineCount: number
  subtotalCents: number
  /** For the host of a placed group only: where to follow the order. */
  trackingToken: string | null
}

export interface GroupRefusal { ok: false, status: 401 | 403 | 404 | 409 | 422 | 429, reason: string }

export type GroupAnswer<T = GroupView> = { ok: true, data: T } | GroupRefusal

interface GroupRow {
  placeBy?: string | null
  id: number
  code: string
  host_name: string
  status: 'open' | 'locked' | 'ordered' | 'cancelled'
  payment_mode: 'host' | 'split'
  business_id: number
  customer_id: number | null
  created_at: string
}

interface LineRow {
  id: number
  created_at: string
  member_name: string
  member_key: string
  product_id: number
  quantity: number
  modifier_ids: string
  notes: string
}

/** A code as it appears in a link, or empty when it could not be one. */
export function normalizeGroupCode(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return CODE_PATTERN.test(code) ? code : ''
}

/** A name as somebody typed it: one line, trimmed, short enough to write on a bag. */
export function groupMemberName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, NAME_LIMIT) : ''
}

/**
 * Whose lines a row is, as the row stores it.
 *
 * The customer this browser or account buys as, which is the identity an
 * order of theirs would carry. Never sent to a client: a member is told which
 * lines are theirs, not what anybody's key is.
 */
function memberKey(customerId: number): string {
  return `c${customerId}`
}


export function groupDeadline(createdAt: string, placeBy: number | null): number {
  const expires = (parseSqlDateTime(createdAt)?.valueOf() ?? Number.NaN) + GROUP_LIFETIME_MS
  return placeBy === null ? expires : Math.min(expires, placeBy)
}

function expiresAt(group: GroupRow): number {
  return groupDeadline(group.created_at, group.placeBy ? parseSqlDateTime(group.placeBy)?.valueOf() ?? Number.NaN : null)
}

function statusOf(group: GroupRow, now: number): GroupView['status'] {
  const live = group.status === 'open' || group.status === 'locked'
  return live && now > expiresAt(group) ? 'expired' : group.status
}

function parseIds(value: unknown): number[] {
  try {
    const ids = JSON.parse(String(value ?? '[]'))
    return Array.isArray(ids) ? ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0) : []
  }
  catch {
    return []
  }
}

async function groupByCode(code: unknown): Promise<GroupRow | null> {
  const wanted = normalizeGroupCode(code)
  if (!wanted)
    return null

  const group = await db.selectFrom('group_orders').where('code', '=', wanted).selectAll().executeTakeFirst() as GroupRow | undefined
  if (group?.payment_mode === 'split' && group.status === 'locked') {
    const saved = await db.selectFrom('group_checkouts').where('group_order_id', '=', Number(group.id))
      .select(['checkout']).executeTakeFirst()
    if (saved)
      group.placeBy = JSON.parse(String(saved.checkout)).placeBy
  }
  return group ?? null
}

export async function groupPaymentOpen(code: string): Promise<boolean> {
  const group = await groupByCode(code)
  return group?.payment_mode === 'split' && statusOf(group, Date.now()) === 'locked'
}

async function businessOf(group: GroupRow): Promise<{ id: number, slug: string, name: string, currency: string } | null> {
  const business = await db.selectFrom('businesses')
    .where('businesses.id', '=', Number(group.business_id))
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .select(['businesses.id', 'businesses.slug', 'businesses.name', 'markets.currency'])
    .executeTakeFirst() as Record<string, unknown> | undefined

  return business
    ? { id: Number(business.id), slug: String(business.slug), name: String(business.name), currency: String(business.currency ?? 'usd') }
    : null
}

/**
 * A group's rows in the one order everything reads them in: person by person
 * in the order they joined, each person's lines in the order they added them.
 *
 * The placed order's items are written in this order, and the kitchen's board
 * reads the names back in it, so the two cannot disagree about whose dish is
 * whose. "Joined" is the time on a member's oldest line, which `putGroupLines`
 * carries over when a basket is rewritten, so changing a quantity does not
 * send somebody to the back of the list.
 */
async function linesOf(groupId: number): Promise<LineRow[]> {
  const rows = await db.selectFrom('group_order_lines').where('group_order_id', '=', groupId)
    .orderBy('id').selectAll().execute() as unknown as LineRow[]

  const joined = new Map<string, number>()
  for (const row of rows)
    joined.set(row.member_key, Math.min(joined.get(row.member_key) ?? Number.POSITIVE_INFINITY, parseSqlDateTime(row.created_at)?.valueOf() ?? Number.NaN))

  // Two people in the same second are told apart by who they are, never by
  // which of them saved last.
  const person = (key: string) => Number(key.slice(1)) || 0
  return rows.sort((a, b) => (joined.get(a.member_key)! - joined.get(b.member_key)!)
    || (person(a.member_key) - person(b.member_key))
    || (a.id - b.id))
}

/** The customer ids a viewer buys as, and whether they could be told apart from nobody at all. */
async function viewerKeys(viewer: GroupViewer): Promise<Set<string>> {
  return new Set((await customerIdsForBuyer(viewer.visitorToken, viewer.userId)).map(memberKey))
}

async function isHost(group: GroupRow, viewer: GroupViewer): Promise<boolean> {
  return group.customer_id != null && (await viewerKeys(viewer)).has(memberKey(Number(group.customer_id)))
}

async function shape(group: GroupRow, viewer: GroupViewer, now = Date.now()): Promise<GroupView | null> {
  const business = await businessOf(group)
  if (!business)
    return null

  const rows = await linesOf(Number(group.id))
  const mine = await viewerKeys(viewer)
  const host = group.customer_id == null ? '' : memberKey(Number(group.customer_id))
  const viewerIsHost = host !== '' && mine.has(host)

  const productIds = [...new Set(rows.map(row => Number(row.product_id)))]
  const products = productIds.length
    ? await db.selectFrom('products').where('id', 'in', productIds).select(['id', 'name', 'price']).execute() as Array<{ id: number, name: string, price: number }>
    : []
  const productById = new Map(products.map(product => [Number(product.id), product]))

  const optionIds = [...new Set(rows.flatMap(row => parseIds(row.modifier_ids)))]
  const options = optionIds.length
    ? await db.selectFrom('modifiers').where('id', 'in', optionIds).select(['id', 'name', 'price_delta_cents']).execute() as Array<{ id: number, name: string, price_delta_cents: number }>
    : []
  const optionById = new Map(options.map(option => [Number(option.id), option]))

  const members = new Map<string, GroupMemberView>()
  for (const row of rows) {
    const product = productById.get(Number(row.product_id))
    const modifierIds = parseIds(row.modifier_ids)
    const chosen = modifierIds.map(id => optionById.get(id)).filter(Boolean) as typeof options
    const unitCents = Number(product?.price ?? 0) + chosen.reduce((sum, option) => sum + Number(option.price_delta_cents ?? 0), 0)
    const quantity = Number(row.quantity ?? 1)

    const member = members.get(row.member_key) ?? {
      name: row.member_name,
      mine: mine.has(row.member_key),
      host: row.member_key === host,
      lines: [],
      subtotalCents: 0,
    }
    // The name on the newest line is the one they last gave.
    member.name = row.member_name
    member.lines.push({
      id: Number(row.id),
      productId: Number(row.product_id),
      name: String(product?.name ?? ''),
      quantity,
      modifierIds,
      labels: chosen.map(option => String(option.name)),
      notes: String(row.notes ?? ''),
      unitCents,
      lineCents: unitCents * quantity,
    })
    member.subtotalCents += unitCents * quantity
    members.set(row.member_key, member)
  }

  const status = statusOf(group, now)
  const list = [...members.values()]
  let trackingToken: string | null = null
  if (status === 'ordered' && viewerIsHost) {
    const order = await db.selectFrom('orders').where('group_order_id', '=', Number(group.id))
      .select(['tracking_token']).orderBy('id', 'desc').executeTakeFirst() as { tracking_token?: string } | undefined
    trackingToken = order?.tracking_token ? String(order.tracking_token) : null
  }

  return {
    code: group.code,
    status,
    hostName: group.host_name,
    isHost: viewerIsHost,
    split: group.payment_mode === 'split',
    splitAvailable: viewerIsHost && !('reason' in sandboxKeys()),
    myName: list.find(member => member.mine)?.name ?? (viewerIsHost ? group.host_name : ''),
    business: { slug: business.slug, name: business.name, currency: business.currency },
    expiresAt: new Date(expiresAt(group)).toISOString(),
    members: list,
    memberCount: list.length,
    lineCount: rows.length,
    subtotalCents: list.reduce((sum, member) => sum + member.subtotalCents, 0),
    trackingToken,
  }
}

const missing = (): GroupRefusal => ({ ok: false, status: 404, reason: t('group_order.missing') })

/**
 * Start a group at a restaurant.
 *
 * Only where an order could be placed at all: a partner that is listed, in a
 * market that is taking orders. A group nobody could check out is an
 * invitation to a lunch that is not coming.
 */
export async function startGroupOrder(viewer: GroupViewer, body: any): Promise<GroupAnswer> {
  const hostName = groupMemberName(body?.name)
  if (!hostName)
    return { ok: false, status: 422, reason: t('group_order.name_needed') }

  const business = await db.selectFrom('businesses')
    .where('slug', '=', String(body?.businessSlug ?? ''))
    .where('deleted_at', 'is', null)
    .select(['id', 'is_partner', 'market_id', 'offers_delivery', 'offers_pickup'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!business || Number(business.is_partner) !== 1 || (Number(business.offers_delivery) !== 1 && Number(business.offers_pickup) !== 1))
    return { ok: false, status: 422, reason: t('group_order.not_here') }

  const market = await db.selectFrom('markets').where('id', '=', Number(business.market_id)).select(['orders_paused']).executeTakeFirst() as { orders_paused?: number } | undefined
  if (Number(market?.orders_paused) === 1)
    return { ok: false, status: 422, reason: t('checkout.market_orders_paused') }

  const customerId = await customerForBuyer(viewer.visitorToken, viewer.userId, hostName)
  if (customerId === null)
    return { ok: false, status: 401, reason: t('checkout.buyer_session_required') }

  // The link is the invitation, so the code is long and random, like a tracking code.
  const code = crypto.randomUUID().replace(/-/g, '')
  await db.insertInto('group_orders').values({
    uuid: crypto.randomUUID(),
    code,
    host_name: hostName,
    status: 'open',
    business_id: Number(business.id),
    customer_id: customerId,
  } as never).executeTakeFirst()

  return { ok: true, data: (await shape((await groupByCode(code))!, viewer))! }
}

/**
 * Read a group, from the page of the restaurant it belongs to.
 *
 * The slug is part of the question. A code opened on another restaurant's
 * page finds nothing, so a group cannot be read, or added to, against a menu
 * it was never started on.
 */
export async function readGroupOrder(code: unknown, businessSlug: unknown, viewer: GroupViewer, now = Date.now()): Promise<GroupAnswer> {
  const group = await groupByCode(code)
  const view = group ? await shape(group, viewer, now) : null
  if (!view || view.business.slug !== String(businessSlug ?? ''))
    return missing()

  return { ok: true, data: view }
}

/** The group, when it can still be added to by this viewer, or why not. */
async function writable(code: unknown, viewer: GroupViewer, now: number): Promise<{ ok: true, group: GroupRow, host: boolean } | GroupRefusal> {
  const group = await groupByCode(code)
  if (!group)
    return missing()

  const status = statusOf(group, now)
  const host = await isHost(group, viewer)
  if (status === 'ordered' || status === 'cancelled' || status === 'expired')
    return { ok: false, status: 409, reason: t(`group_order.closed_${status}`) }
  if (group.payment_mode === 'split')
    return { ok: false, status: 409, reason: t('group_order.split_locked') }
  // The host locks it to check out, and may still tidy their own lines.
  if (status === 'locked' && !host)
    return { ok: false, status: 409, reason: t('group_order.closed_locked') }

  return { ok: true, group, host }
}

/**
 * Replace this member's lines with what their basket now holds.
 *
 * The whole basket at once, the way the page keeps it, so two taps in a row
 * cannot leave the group holding half of each. Only this member's rows are
 * touched. A dish has to be on this restaurant's menu to be written; whether
 * its options are a valid choice is decided when the order is priced, by the
 * code that decides it for every order.
 */
export async function putGroupLines(code: unknown, viewer: GroupViewer, body: any, now = Date.now()): Promise<GroupAnswer> {
  const found = await writable(code, viewer, now)
  if (!found.ok)
    return found

  const { group } = found
  const name = groupMemberName(body?.name) || (found.host ? group.host_name : '')
  if (!name)
    return { ok: false, status: 422, reason: t('group_order.name_needed') }

  // Only an explicit empty basket clears a member's existing lines.
  if (!Array.isArray(body?.lines))
    return { ok: false, status: 422, reason: t('group_order.line_invalid') }
  const raw = body.lines
  if (raw.length > GROUP_LINE_LIMIT)
    return { ok: false, status: 409, reason: t('group_order.too_many_lines', { limit: GROUP_LINE_LIMIT }) }
  const lines: Array<{ productId: number, quantity: number, selection: string, notes: string }> = []
  for (const line of raw) {
    const quantity = lineQuantity(line?.quantity ?? 1)
    if (quantity === null)
      return { ok: false, status: 422, reason: t('checkout.line_quantity', { max: MAX_LINE_QUANTITY }) }
    const modifierIds = lineModifierIds(line?.modifierIds)
    // GroupOrderLine stores the complete selection in a 500-character JSON field.
    const selection = modifierIds && JSON.stringify(modifierIds)
    if (selection === null || selection.length > 500)
      return { ok: false, status: 422, reason: t('order_errors.option_unavailable') }
    lines.push({
      productId: Number(line?.productId),
      quantity,
      selection,
      notes: typeof line?.notes === 'string' ? line.notes.slice(0, 300) : '',
    })
  }

  if (lines.some(line => !Number.isSafeInteger(line.productId) || line.productId < 1))
    return { ok: false, status: 422, reason: t('group_order.line_invalid') }

  if (lines.length > 0) {
    const ids = [...new Set(lines.map(line => line.productId))]
    const products = await db.selectFrom('products').where('id', 'in', ids).select(['id', 'business_id', 'archived_at']).execute() as Array<Record<string, unknown>>
    const onMenu = new Set(products.filter(product => Number(product.business_id) === Number(group.business_id) && product.archived_at == null).map(product => Number(product.id)))
    if (ids.some(id => !onMenu.has(id)))
      return { ok: false, status: 422, reason: t('group_order.line_invalid') }
  }

  const customerId = await customerForBuyer(viewer.visitorToken, viewer.userId, name)
  if (customerId === null)
    return { ok: false, status: 401, reason: t('checkout.buyer_session_required') }
  const key = memberKey(customerId)
  // Someone who signed in part way through is the same diner under two keys.
  const keys = [...new Set([key, ...await viewerKeys(viewer)])]
  if (!paced(Number(group.id), key, now))
    return { ok: false, status: 429, reason: t('group_order.slow_down') }

  const refused = await db.transaction(async () => {
    const liveGroup = await db.selectFrom('group_orders')
      .where('id', '=', Number(group.id))
      .select(['status', 'payment_mode'])
      .executeTakeFirst() as { status: string, payment_mode: string } | undefined
    if (liveGroup?.payment_mode === 'split')
      return t('group_order.split_locked')
    const liveStatus = liveGroup
      ? statusOf({ ...group, status: liveGroup.status as typeof group.status }, now)
      : 'expired'
    if (liveStatus !== 'open' && !(liveStatus === 'locked' && found.host))
      return t('group_order.closed_locked')

    const paidShare = await db.selectFrom('group_order_shares')
      .where('group_order_id', '=', Number(group.id))
      .where('status', '=', 'paid')
      .select(['id'])
      .executeTakeFirst()
    if (paidShare)
      return t('group_order.closed_locked')

    const others = await db.selectFrom('group_order_lines').where('group_order_id', '=', Number(group.id))
      .where('member_key', 'not in', keys).select(['member_key']).execute() as Array<{ member_key: string }>

    if (lines.length > 0 && new Set(others.map(row => row.member_key)).size >= GROUP_MEMBER_LIMIT)
      return t('group_order.too_many_people', { limit: GROUP_MEMBER_LIMIT })
    if (others.length + lines.length > GROUP_LINE_LIMIT)
      return t('group_order.too_many_lines', { limit: GROUP_LINE_LIMIT })

    // When they joined stays when they joined, however often the basket changes.
    const mine = await db.selectFrom('group_order_lines').where('group_order_id', '=', Number(group.id))
      .where('member_key', 'in', keys).select(['created_at']).orderBy('id').executeTakeFirst() as { created_at?: string } | undefined

    await db.deleteFrom('group_order_lines').where('group_order_id', '=', Number(group.id)).where('member_key', 'in', keys).execute()
    for (const line of lines) {
      await db.insertInto('group_order_lines').values({
        uuid: crypto.randomUUID(),
        ...(mine?.created_at ? { created_at: mine.created_at } : {}),
        group_order_id: Number(group.id),
        member_name: name,
        member_key: key,
        product_id: line.productId,
        quantity: line.quantity,
        modifier_ids: line.selection,
        notes: line.notes,
      } as never).executeTakeFirst()
    }

    return null
  }, sqliteWriteOptions())

  if (refused)
    return { ok: false, status: 409, reason: refused }

  return { ok: true, data: (await shape(group, viewer, now))! }
}

/** Change the name this member's lines carry. */
export async function renameGroupMember(code: unknown, viewer: GroupViewer, body: any, now = Date.now()): Promise<GroupAnswer> {
  return db.transaction(async (): Promise<GroupAnswer> => {
    const found = await writable(code, viewer, now)
    if (!found.ok)
      return found

    const name = groupMemberName(body?.name)
    if (!name)
      return { ok: false, status: 422, reason: t('group_order.name_needed') }

    const keys = [...await viewerKeys(viewer)]
    if (keys.length > 0) {
      await db.updateTable('group_order_lines').set({ member_name: name } as never)
        .where('group_order_id', '=', Number(found.group.id)).where('member_key', 'in', keys).execute()
    }
    if (found.host)
      await db.updateTable('group_orders').set({ host_name: name } as never).where('id', '=', Number(found.group.id)).execute()

    return { ok: true, data: (await shape({ ...found.group, host_name: found.host ? name : found.group.host_name }, viewer, now))! }
  }, sqliteWriteOptions())
}

/** Take one line out: your own, or anybody's when the group is yours. */
export async function removeGroupLine(code: unknown, lineId: number, viewer: GroupViewer, now = Date.now()): Promise<GroupAnswer> {
  return db.transaction(async (): Promise<GroupAnswer> => {
    const found = await writable(code, viewer, now)
    if (!found.ok)
      return found

    const line = Number.isSafeInteger(lineId)
      ? await db.selectFrom('group_order_lines').where('id', '=', lineId).where('group_order_id', '=', Number(found.group.id))
          .select(['id', 'member_key']).executeTakeFirst() as { id: number, member_key: string } | undefined
      : undefined
    if (!line)
      return missing()
    if (!found.host && !(await viewerKeys(viewer)).has(line.member_key))
      return { ok: false, status: 403, reason: t('group_order.not_yours') }

    await db.deleteFrom('group_order_lines').where('id', '=', Number(line.id)).execute()
    return { ok: true, data: (await shape(found.group, viewer, now))! }
  }, sqliteWriteOptions())
}

/** The host stops additions before checking out, opens it again, or calls it off. */
export async function setGroupStatus(code: unknown, viewer: GroupViewer, wanted: 'open' | 'locked' | 'cancelled', now = Date.now()): Promise<GroupAnswer> {
  return db.transaction(async (): Promise<GroupAnswer> => {
    const group = await groupByCode(code)
    if (!group)
      return missing()
    if (!await isHost(group, viewer))
      return { ok: false, status: 403, reason: t('group_order.host_only') }

    const status = statusOf(group, now)
    if (status !== 'open' && status !== 'locked')
      return { ok: false, status: 409, reason: t(`group_order.closed_${status}`) }

    if (wanted === 'open' || wanted === 'cancelled') {
      const pendingCard = await db.selectFrom('group_order_shares')
        .where('group_order_id', '=', Number(group.id))
        .where('status', '=', 'pending')
        .where('stripe_payment_intent_id', 'is not', null)
        .select(['id'])
        .executeTakeFirst()
      if (pendingCard)
        return { ok: false, status: 409, reason: 'A diner has started a card payment. Resolve it before changing the group.' }
      const paidShare = await db.selectFrom('group_order_shares')
        .where('group_order_id', '=', Number(group.id))
        .where('status', '=', 'paid')
        .select(['id'])
        .executeTakeFirst()
      if (paidShare)
        return { ok: false, status: 409, reason: 'Cannot unlock or cancel a group order after split-pay shares have been paid.' }
    }

    const endSplit = group.payment_mode === 'split' && wanted !== 'locked'
    if (endSplit) {
      await db.deleteFrom('group_order_shares').where('group_order_id', '=', Number(group.id)).execute()
      await db.deleteFrom('group_checkouts').where('group_order_id', '=', Number(group.id)).execute()
    }
    await db.updateTable('group_orders').set({ status: wanted, ...(endSplit ? { payment_mode: 'host' } : {}) } as never).where('id', '=', Number(group.id)).execute()
    return { ok: true, data: (await shape({ ...group, status: wanted }, viewer, now))! }
  }, sqliteWriteOptions())
}

export interface GroupForOrder {
  groupId: number
  /** The lines of the order, in the order they are written. */
  lines: OrderRequestLine[]
  /** Who each of those lines is for, by position. */
  names: string[]
  /** Internal buyer identities for allocating the priced lines. */
  memberKeys: string[]
}

/**
 * What a group order is made of, for the code that prices and places it.
 *
 * Asked by whoever is checking out, and answered only to the person who
 * started the group, at the restaurant it was started at. The lines are these
 * rows: whatever the request said the others ordered was never read.
 */
export async function groupOrderLines(code: unknown, businessId: number, viewer: GroupViewer, now = Date.now(), settlingGroupId?: number): Promise<{ ok: true, group: GroupForOrder } | { ok: false, reason: string }> {
  const group = await groupByCode(code)
  if (!group || Number(group.business_id) !== businessId)
    return { ok: false, reason: t('group_order.missing') }
  if (!await isHost(group, viewer))
    return { ok: false, reason: t('group_order.host_only') }

  const status = statusOf(group, now)
  if (status !== 'open' && status !== 'locked')
    return { ok: false, reason: t(`group_order.closed_${status}`) }

  if (settlingGroupId === undefined ? group.payment_mode === 'split'
    : group.payment_mode !== 'split' || status !== 'locked' || Number(group.id) !== settlingGroupId)
    return { ok: false, reason: t('group_order.split_locked') }

  const rows = await linesOf(Number(group.id))
  return {
    ok: true,
    group: {
      groupId: Number(group.id),
      lines: rows.map(row => ({ productId: Number(row.product_id), quantity: Number(row.quantity), modifierIds: parseIds(row.modifier_ids), notes: String(row.notes ?? '') })),
      names: rows.map(row => row.member_name),
      memberKeys: rows.map(row => row.member_key),
    },
  }
}

/** Close a group whose order has been written, in that order's own transaction. */
export async function markGroupOrdered(groupId: number): Promise<void> {
  await db.updateTable('group_orders').set({ status: 'ordered' } as never).where('id', '=', groupId).execute()
}

/**
 * Who each item of a placed group order is for, by position.
 *
 * The items were written in `linesOf` order and a placed group takes no more
 * changes, so reading the names in that order again gives the kitchen a name
 * per dish to bag by. Anything added to the order afterwards is past the end
 * of the list and has no name, which is the truth about it.
 */
export async function groupNamesForOrder(groupOrderId: unknown): Promise<string[]> {
  const id = Number(groupOrderId)
  if (!Number.isSafeInteger(id) || id < 1)
    return []

  return (await linesOf(id)).map(row => row.member_name)
}
