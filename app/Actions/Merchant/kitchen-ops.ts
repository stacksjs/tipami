import { isKitchenPaused, pauseUntilForMinutes } from '@stacksjs/commerce/kitchen-status'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { itemOptionLabels } from '../Order/item-options'
import { JobPermanentFailError } from '@stacksjs/queue'
import { storeJob } from '@stacksjs/queue/utils'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { emailKitchenEscalation, notifyKitchenOrder } from '../Notify/dispatch'
import { kitchenPrepMinutesSql, scheduledHandoff } from '../Order/order-times'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'
import { removedItemIds } from '../Order/substitution-credit'
import { AWAITING_PAYMENT, kitchenActionAt } from './board'

/**
 * Kitchen operations toolkit for busy restaurants:
 * - One-tap Busy Mode (pause incoming orders for 15/30/60m or rest of day,
 *   or add +10/+20/+30m prep buffer so quotes stay honest).
 * - Network thermal printer configuration + ESC/POS kitchen ticket payload
 *   builder (compatible with Craft native TCP-9100 printing and web print).
 * - One push per order when it becomes the kitchen's to make.
 * - Automatic escalation for unacknowledged orders (> 4 minutes in PENDING).
 * - Actionable merchant analytics (top dishes by thumbs-up %, repeat buyers,
 *   promo ROI, peak hours, and transparent commission savings).
 */

export interface KitchenStatusSummary {
  slug: string
  basePrepMinutes: number
  busyPrepBumpMinutes: number
  effectivePrepMinutes: number
  ordersPaused: boolean
  ordersPausedUntil: string | null
  printerHost: string
  printerPort: number
}

export interface KitchenTicketPayload {
  orderId: number
  orderNumber: string
  businessName: string
  orderType: string
  placedAt: string
  customerName: string
  specialInstructions: string
  items: Array<{
    quantity: number
    name: string
    modifiers: string[]
    notes: string
  }>
  escPosBase64: string
}

export interface MerchantAnalyticsReport {
  slug: string
  windowDays: number
  orderCount: number
  grossRevenueCents: number
  averageOrderCents: number
  repeatBuyerRatePercent: number
  uniqueBuyers: number
  repeatBuyers: number
  estimatedCommissionSavedCents: number
  topDishes: Array<{
    productId: number
    name: string
    unitsSold: number
    revenueCents: number
    thumbsUp: number
    thumbsDown: number
    approvalPercent: number | null
  }>
  promoPerformance: Array<{
    code: string
    uses: number
    discountCents: number
    attributedRevenueCents: number
  }>
  /** Hours of the day on the business's market clock (`timeZone`), busiest first. */
  peakHours: Array<{ hour: number, orders: number }>
  /** The IANA zone `peakHours` are counted in. */
  timeZone: string
}

export async function kitchenStatusFor(slug: string, now = new Date()): Promise<KitchenStatusSummary | null> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return null

  const base = Math.max(5, Number(biz.prep_time_minutes ?? 20))
  const bump = Math.max(0, Number(biz.busy_prep_bump_minutes ?? 0))
  const until = biz.orders_paused_until ? String(biz.orders_paused_until) : null
  const paused = isKitchenPaused(until, now)

  return {
    slug: String(biz.slug),
    basePrepMinutes: base,
    busyPrepBumpMinutes: bump,
    effectivePrepMinutes: base + bump,
    ordersPaused: paused,
    ordersPausedUntil: paused ? until : null,
    printerHost: String(biz.printer_host ?? ''),
    printerPort: Number(biz.printer_port ?? 9100),
  }
}

export async function setKitchenBusyMode(
  slug: string,
  input: {
    pauseMinutes?: number | null
    pauseRestOfDay?: boolean
    busyPrepBumpMinutes?: number
  },
  now = new Date(),
): Promise<{ ok: true, status: KitchenStatusSummary } | { ok: false, status: 404 | 422, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'prep_time_minutes', 'busy_prep_bump_minutes', 'orders_paused_until'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const updates: Record<string, unknown> = {
    updated_at: now.toISOString(),
  }

  if (input.pauseRestOfDay) {
    const end = new Date(now)
    end.setUTCHours(23, 59, 59, 0)
    if (end.getTime() <= now.getTime())
      end.setUTCDate(end.getUTCDate() + 1)
    updates.orders_paused_until = end.toISOString()
  }
  else if (input.pauseMinutes !== undefined) {
    if (input.pauseMinutes === null || input.pauseMinutes <= 0) {
      updates.orders_paused_until = null
    }
    else {
      const clamped = Math.min(720, Math.round(input.pauseMinutes))
      updates.orders_paused_until = pauseUntilForMinutes(clamped, now)
    }
  }

  if (input.busyPrepBumpMinutes !== undefined) {
    const bump = Math.max(0, Math.min(90, Math.round(Number(input.busyPrepBumpMinutes) || 0)))
    updates.busy_prep_bump_minutes = bump
  }

  await db.updateTable('businesses')
    .set(updates as never)
    .where('id', '=', Number(biz.id))
    .execute()

  const status = await kitchenStatusFor(slug, now)
  return { ok: true, status: status! }
}

export async function saveKitchenPrinter(
  slug: string,
  input: { host: string, port?: number },
): Promise<{ ok: true, host: string, port: number } | { ok: false, status: 404 | 422, reason: string }> {
  const host = String(input.host ?? '').trim().slice(0, 120)
  const port = Math.max(1, Math.min(65535, Math.round(Number(input.port ?? 9100) || 9100)))

  if (host && !/^[a-z0-9._:-]+$/i.test(host))
    return { ok: false, status: 422, reason: 'Printer host must be a valid local IP address or hostname.' }

  const biz = await db.selectFrom('businesses').where('slug', '=', slug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.updateTable('businesses')
    .set({
      printer_host: host || null,
      printer_port: port,
      updated_at: new Date().toISOString(),
    } as never)
    .where('id', '=', Number(biz.id))
    .execute()

  return { ok: true, host, port }
}

function encodeEscPosTicket(ticket: Omit<KitchenTicketPayload, 'escPosBase64'>): string {
  const out: number[] = []
  const pushBytes = (...bytes: number[]) => out.push(...bytes)
  const pushLine = (line: string) => {
    const clean = line.replace(/[^\x20-\x7E]/g, '?')
    for (let i = 0; i < clean.length; i++)
      out.push(clean.charCodeAt(i))
    out.push(0x0A)
  }

  pushBytes(0x1B, 0x40) // ESC @ initialize
  pushBytes(0x1B, 0x61, 0x01) // center
  pushBytes(0x1B, 0x45, 0x01) // bold on
  pushLine(ticket.businessName.toUpperCase())
  pushLine(`${ticket.orderType} - ORDER ${ticket.orderNumber}`)
  pushBytes(0x1B, 0x45, 0x00) // bold off
  pushBytes(0x1B, 0x61, 0x00) // left
  pushLine('--------------------------------')
  pushLine(`Customer: ${ticket.customerName}`)
  pushLine(`Placed:   ${ticket.placedAt}`)
  pushLine('--------------------------------')

  for (const item of ticket.items) {
    pushBytes(0x1B, 0x45, 0x01)
    pushLine(`${item.quantity}x ${item.name}`)
    pushBytes(0x1B, 0x45, 0x00)
    for (const mod of item.modifiers)
      pushLine(`   + ${mod}`)
    if (item.notes)
      pushLine(`   NOTE: ${item.notes}`)
  }

  if (ticket.specialInstructions) {
    pushLine('--------------------------------')
    pushLine(`ORDER NOTE: ${ticket.specialInstructions}`)
  }

  pushLine('--------------------------------')
  pushBytes(0x0A, 0x0A, 0x0A)
  pushBytes(0x1D, 0x56, 0x42, 0x00) // GS V B 0 partial cut

  return Buffer.from(out).toString('base64')
}

export async function kitchenTicketForOrder(
  slug: string,
  orderId: number,
): Promise<{ ok: true, ticket: KitchenTicketPayload } | { ok: false, status: 404, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .where('business_id', '=', Number(biz.id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }

  const [customer, rawItems] = await Promise.all([
    order.customer_id
      ? db.selectFrom('customers').where('id', '=', Number(order.customer_id)).select(['name']).executeTakeFirst()
      : Promise.resolve(undefined),
    db.selectFrom('order_items')
      .where('order_id', '=', orderId)
      .orderBy('id')
      .select(['id', 'product_name', 'quantity', 'special_instructions'])
      .execute() as unknown as Promise<Array<{ id: number, product_name: string | null, quantity: number, special_instructions: string | null }>>,
  ])

  const removed = await removedItemIds([orderId])
  const cooked = rawItems.filter(item => !removed.has(Number(item.id)))
  const modifiersByItem = await itemOptionLabels(cooked.map(item => Number(item.id)), 'ticket')

  const base: Omit<KitchenTicketPayload, 'escPosBase64'> = {
    orderId,
    orderNumber: `#${orderId}`,
    businessName: String(biz.name),
    orderType: String(order.order_type ?? 'PICKUP'),
    placedAt: String(order.created_at ?? new Date().toISOString()),
    customerName: String((customer as { name?: string } | undefined)?.name ?? 'Guest'),
    specialInstructions: String(order.special_instructions ?? ''),
    items: cooked.map(item => ({
      quantity: Math.max(1, Number(item.quantity ?? 1)),
      name: String(item.product_name ?? 'Item'),
      modifiers: modifiersByItem.get(Number(item.id)) ?? [],
      notes: String(item.special_instructions ?? ''),
    })),
  }

  return {
    ok: true,
    ticket: {
      ...base,
      escPosBase64: encodeEscPosTicket(base),
    },
  }
}

/**
 * Tell each kitchen about the orders that have just become its to make.
 *
 * An order gets there by many roads: placed with nothing left to pay, a card
 * payment confirmed by webhook or by a later check, a wallet transfer, a round
 * at a table, or a scheduled order whose preparation time has come. Rather
 * than a call on each of them, this reads the one rule the board itself shows
 * an order by (`AWAITING_PAYMENT`, `kitchenActionAt`), and only sees orders
 * whose placing has committed.
 *
 * Each order is announced once: the conditional UPDATE is the claim, and the
 * push is a job written with it. An order the kitchen has already started
 * needs none, and a farm box is packed on its day rather than on a bell.
 */
export async function announceKitchenOrders(now = new Date()): Promise<{ announcedOrderIds: number[] }> {
  const waiting = await db.unsafe(`
    SELECT orders.id, orders.status, orders.order_type, orders.scheduled_for, businesses.prep_time_minutes, businesses.busy_prep_bump_minutes,
      EXISTS (
        SELECT 1 FROM push_device_kitchens AS kitchen JOIN push_devices AS device ON device.id = kitchen.push_device_id
        WHERE kitchen.business_id = orders.business_id AND device.active = 1
      ) AS has_device
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    WHERE orders.status = 'PENDING'
      AND orders.kitchen_notified_at IS NULL
      AND orders.kitchen_acknowledged_at IS NULL
      AND COALESCE((${AWAITING_PAYMENT}), 0) = 0
      AND NOT EXISTS (SELECT 1 FROM csa_boxes WHERE csa_boxes.order_id = orders.id)
    ORDER BY orders.id ASC
  `).execute() as Array<{ id: number, status: string, order_type: string | null, scheduled_for: unknown, prep_time_minutes: number | null, busy_prep_bump_minutes: number | null, has_device: number }>

  const announcedOrderIds: number[] = []
  for (const order of waiting) {
    const actionAt = kitchenActionAt(scheduledHandoff(order.scheduled_for, order.order_type), order.status, order.order_type, order)
    if (actionAt !== null && actionAt > now.valueOf())
      continue

    const claimed = await db.transaction(async () => {
      const rows = await db.unsafe(`
        UPDATE orders SET kitchen_notified_at = ?
        WHERE id = ? AND status = 'PENDING' AND kitchen_notified_at IS NULL AND kitchen_acknowledged_at IS NULL
        RETURNING id
      `, [now.toISOString(), Number(order.id)]).execute() as unknown[]
      if (rows.length === 0)
        return false
      // Claimed with no device too: one signed up later is not rung for orders already on the board.
      if (Number(order.has_device) === 1) {
        await storeJob('SendKitchenOrderPush', {
          queue: KITCHEN_ESCALATION_QUEUE,
          payload: { orderId: Number(order.id) } satisfies KitchenOrderPushPayload,
          maxTries: KITCHEN_ORDER_PUSH_TRIES,
          backoff: [10, 30],
        })
      }
      return true
    }, sqliteWriteOptions())
    if (claimed)
      announcedOrderIds.push(Number(order.id))
  }
  return { announcedOrderIds }
}

/** An order still waiting for the kitchen, with what an alert about it says. */
async function unacknowledgedOrder(orderId: number): Promise<{ id: number, businessId: number, orderType: string, itemCount: number, farmBox: boolean } | null> {
  const [order] = await db.unsafe(`
    SELECT orders.id, orders.business_id, orders.order_type,
      (SELECT COALESCE(SUM(quantity), 1) FROM order_items WHERE order_id = orders.id) AS item_count,
      EXISTS (SELECT 1 FROM csa_boxes WHERE csa_boxes.order_id = orders.id) AS farm_box
    FROM orders
    WHERE orders.id = ? AND orders.status = 'PENDING' AND orders.kitchen_acknowledged_at IS NULL
  `, [Number(orderId)]).execute() as Array<{ id: number, business_id: number, order_type: string | null, item_count: number | null, farm_box: number }>
  return order
    ? {
        id: Number(order.id),
        businessId: Number(order.business_id),
        orderType: String(order.order_type ?? 'PICKUP'),
        itemCount: Math.max(1, Number(order.item_count ?? 1)),
        farmBox: Number(order.farm_box) === 1,
      }
    : null
}

/**
 * Ring the kitchen's devices for a new order, from the job
 * `announceKitchenOrders` queued with its claim. A send that reached none of
 * them for a reason that can pass is retried; a kitchen that still hears
 * nothing is escalated a few minutes later.
 */
export async function sendKitchenOrderPush(payload: KitchenOrderPushPayload): Promise<{ sent: number, skipped?: 'resolved' }> {
  const order = await unacknowledgedOrder(payload.orderId)
  if (!order)
    return { sent: 0, skipped: 'resolved' }
  const { sent, failed } = await notifyKitchenOrder(order.businessId, { orderId: order.id, orderType: order.orderType, itemCount: order.itemCount })
  if (sent === 0 && failed > 0)
    throw new Error(`New order push for order ${order.id} reached none of ${failed} device(s); retrying`)
  return { sent }
}

/**
 * Page kitchens about orders nobody has picked up. An order for a set time is
 * due once cooking has to start, so the page comes while there is still time.
 */
export async function escalateUnacknowledgedOrders(
  now = new Date(),
  thresholdSeconds = 240,
): Promise<{ escalatedOrderIds: number[] }> {
  const nowIso = now.toISOString()
  const cutoffIso = new Date(now.getTime() - thresholdSeconds * 1000).toISOString()

  const stale = await db.unsafe(`
    SELECT orders.id
    FROM orders
    LEFT JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    WHERE orders.status = 'PENDING'
      AND orders.kitchen_acknowledged_at IS NULL
      AND orders.kitchen_escalated_at IS NULL
      AND orders.order_type IN ('DELIVERY', 'PICKUP')
      AND julianday(orders.created_at) <= julianday(?)
      AND (orders.scheduled_for IS NULL OR orders.scheduled_for = ''
        OR julianday(orders.scheduled_for) - ${kitchenPrepMinutesSql} / 1440.0 <= julianday(?))
      AND NOT (destination.id IS NOT NULL AND destination.stripe_transfer_id IS NULL)
      AND COALESCE((${unconfirmedOrderPayment}), 0) = 0
    ORDER BY orders.id ASC
    LIMIT 25
  `, [cutoffIso, cutoffIso]).execute() as Array<{ id: number }>

  const escalatedOrderIds: number[] = []

  /*
   * Each order is escalated once, and its alert is never lost.
   *
   * The conditional UPDATE is the claim: of two sweeps that both saw the order
   * stale, only one changes the row, and only that one pages the kitchen. The
   * page itself is a queued job written in the same transaction as the claim,
   * so the claim cannot commit without the job that delivers it, and a send
   * that fails is retried by the queue rather than forgotten
   * (`sendKitchenEscalation`).
   */
  for (const order of stale) {
    const claimed = await db.transaction(async () => {
      const rows = await db.unsafe(`
        UPDATE orders SET kitchen_escalated_at = ?
        WHERE id = ? AND status = 'PENDING'
          AND kitchen_acknowledged_at IS NULL AND kitchen_escalated_at IS NULL
        RETURNING id
      `, [nowIso, Number(order.id)]).execute() as unknown[]
      if (rows.length === 0)
        return false

      await storeJob('SendKitchenEscalation', {
        queue: KITCHEN_ESCALATION_QUEUE,
        payload: { orderId: Number(order.id) } satisfies KitchenEscalationPayload,
        maxTries: KITCHEN_ESCALATION_TRIES,
        backoff: [15, 30, 60, 120],
      })
      return true
    }, sqliteWriteOptions())

    if (claimed)
      escalatedOrderIds.push(Number(order.id))
  }

  return { escalatedOrderIds }
}

/** The queue that carries pushes about a live order to phones. */
export const KITCHEN_ESCALATION_QUEUE = 'order-activity'
export const KITCHEN_ESCALATION_TRIES = 5

export const KITCHEN_ORDER_PUSH_TRIES = 3

export interface KitchenEscalationPayload {
  orderId: number
}

export interface KitchenOrderPushPayload {
  orderId: number
}

/**
 * Page the kitchen about an order it has not acknowledged, and the owner by
 * email when no device of the kitchen's could be reached.
 *
 * Run by the `SendKitchenEscalation` job that `escalateUnacknowledgedOrders`
 * queued with its claim. An order the kitchen has acknowledged, or that is no
 * longer waiting, needs no page by the time this runs, and neither does a farm
 * box, which has its whole day to be packed.
 *
 * It counts as delivered only when a phone or an owner was actually told.
 * Anything that can pass (a transport error, a refusal, a timeout, a mail
 * server away) throws, so the queue tries again with backoff. When there is
 * nobody to tell at all, no later try would change that: the job fails for
 * good and stays among the failed jobs, where it can be seen.
 */
export async function sendKitchenEscalation(payload: KitchenEscalationPayload): Promise<{ sent: number, emailed?: number, skipped?: 'resolved' | 'farm_box' }> {
  const order = await unacknowledgedOrder(payload.orderId)
  if (!order)
    return { sent: 0, skipped: 'resolved' }
  if (order.farmBox)
    return { sent: 0, skipped: 'farm_box' }

  const pushed = await notifyKitchenOrder(order.businessId, { orderId: order.id, orderType: order.orderType, itemCount: order.itemCount, escalated: true })
  if (pushed.sent > 0)
    return { sent: pushed.sent }

  const emailed = await emailKitchenEscalation(order.businessId, { orderId: order.id, itemCount: order.itemCount })
  if (emailed.sent > 0)
    return { sent: 0, emailed: emailed.sent }
  if (pushed.failed > 0 || emailed.failed > 0)
    throw new Error(`Kitchen escalation for order ${order.id} reached none of ${pushed.failed} device(s) and ${emailed.failed} owner(s); retrying`)
  throw new JobPermanentFailError(`Kitchen escalation for order ${order.id}: business ${order.businessId} has no device and no owner to tell`)
}

export async function merchantAnalytics(slug: string, windowDays = 30, now = new Date()): Promise<MerchantAnalyticsReport | null> {
  const biz = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.id as id', 'businesses.slug as slug', 'markets.timezone as timezone'])
    .executeTakeFirst() as { id: number, slug: string, timezone: string | null } | undefined
  if (!biz)
    return null

  const timeZone = marketTimezone(biz.timezone)
  const days = Math.max(1, Math.min(365, Math.round(windowDays)))
  // Compared as instants: created_at holds more than one spelling of a time,
  // and the texts do not sort as the instants do.
  const since = new Date(now.getTime() - days * 86_400_000).toISOString()

  const orders = await db.unsafe(`
    SELECT id, customer_id, subtotal_cents, discount_amount, total_amount, coupon_id, created_at
    FROM orders
    WHERE business_id = ?
      AND status NOT IN ('CANCELLED', 'REFUNDED')
      AND COALESCE((${unconfirmedOrderPayment}), 0) = 0
      AND julianday(created_at) >= julianday(?)
  `, [biz.id, since]).execute() as Array<{
    id: number
    customer_id: number | null
    subtotal_cents: number
    discount_amount: number
    total_amount: number
    coupon_id: number | null
    created_at: string
  }>

  const orderCount = orders.length
  const grossRevenueCents = orders.reduce((sum, o) => sum + Math.max(0, Number(o.subtotal_cents ?? 0) - Number(o.discount_amount ?? 0)), 0)
  const averageOrderCents = orderCount > 0 ? Math.round(grossRevenueCents / orderCount) : 0

  // Repeat buyers
  const buyerCounts = new Map<number, number>()
  const hourCounts = new Map<number, number>()
  for (const o of orders) {
    if (o.customer_id)
      buyerCounts.set(Number(o.customer_id), (buyerCounts.get(Number(o.customer_id)) ?? 0) + 1)
    // The hour on the kitchen's own clock: a 19:00 dinner rush in Los Angeles
    // is 03:00 UTC, and a merchant reads their busy hours in local time.
    const placedAt = parseSqlDateTime(o.created_at)
    if (placedAt) {
      const hour = Math.floor(localTime(placedAt, timeZone).minuteOfDay / 60)
      hourCounts.set(hour, (hourCounts.get(hour) ?? 0) + 1)
    }
  }
  const uniqueBuyers = buyerCounts.size
  let repeatBuyers = 0
  for (const count of buyerCounts.values()) {
    if (count >= 2)
      repeatBuyers++
  }
  const repeatBuyerRatePercent = uniqueBuyers > 0 ? Math.round((repeatBuyers / uniqueBuyers) * 100) : 0

  // Tipami charges 0% commission vs typical 25% third-party marketplace fee.
  const estimatedCommissionSavedCents = Math.round(grossRevenueCents * 0.25)

  // Top dishes with per-dish thumbs-up approval rate
  const dishRows = await db.unsafe(`
    SELECT
      oi.product_id,
      COALESCE(p.name, oi.product_name, 'Dish') AS name,
      SUM(oi.quantity) AS units_sold,
      SUM(oi.price * oi.quantity) AS revenue_cents,
      SUM(CASE WHEN oi.rating = 1 THEN 1 ELSE 0 END) AS thumbs_up,
      SUM(CASE WHEN oi.rating = -1 THEN 1 ELSE 0 END) AS thumbs_down
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    LEFT JOIN products p ON p.id = oi.product_id
    WHERE o.business_id = ?
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND julianday(o.created_at) >= julianday(?)
    GROUP BY oi.product_id, COALESCE(p.name, oi.product_name, 'Dish')
    ORDER BY units_sold DESC, thumbs_up DESC
    LIMIT 10
  `, [biz.id, since]).execute() as Array<{
    product_id: number | null
    name: string
    units_sold: number
    revenue_cents: number
    thumbs_up: number
    thumbs_down: number
  }>

  const topDishes = dishRows.map((d) => {
    const up = Number(d.thumbs_up ?? 0)
    const down = Number(d.thumbs_down ?? 0)
    const total = up + down
    return {
      productId: Number(d.product_id ?? 0),
      name: String(d.name),
      unitsSold: Number(d.units_sold ?? 0),
      revenueCents: Number(d.revenue_cents ?? 0),
      thumbsUp: up,
      thumbsDown: down,
      approvalPercent: total > 0 ? Math.round((up / total) * 100) : null,
    }
  })

  // Promo ROI
  const promoRows = await db.unsafe(`
    SELECT
      c.code,
      COUNT(o.id) AS uses,
      SUM(o.discount_amount) AS discount_cents,
      SUM(o.subtotal_cents) AS attributed_revenue_cents
    FROM orders o
    JOIN coupons c ON c.id = o.coupon_id
    WHERE o.business_id = ?
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND julianday(o.created_at) >= julianday(?)
    GROUP BY c.code
    ORDER BY uses DESC
    LIMIT 10
  `, [biz.id, since]).execute() as Array<{
    code: string
    uses: number
    discount_cents: number
    attributed_revenue_cents: number
  }>

  const promoPerformance = promoRows.map(p => ({
    code: String(p.code),
    uses: Number(p.uses ?? 0),
    discountCents: Number(p.discount_cents ?? 0),
    attributedRevenueCents: Number(p.attributed_revenue_cents ?? 0),
  }))

  const peakHours = [...hourCounts.entries()]
    .map(([hour, ordersInHour]) => ({ hour, orders: ordersInHour }))
    .sort((a, b) => b.orders - a.orders)
    .slice(0, 6)

  return {
    slug: String(biz.slug),
    windowDays: days,
    orderCount,
    grossRevenueCents,
    averageOrderCents,
    repeatBuyerRatePercent,
    uniqueBuyers,
    repeatBuyers,
    estimatedCommissionSavedCents,
    topDishes,
    promoPerformance,
    peakHours,
    timeZone,
  }
}
