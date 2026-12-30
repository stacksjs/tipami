import type { DeliveryAddress } from '../Customer/address-registry'
import type { NativePaymentGrant } from '../Payment/checkout'
import type { ArrivalWindow } from './arrival-window'
import type { OrderRequestLine } from './place'
import type { OrderPricing, PricedLine } from './pricing'
import { db, parseSqlDateTime } from '@stacksjs/database'
import { isDestinationChargePlan, orderConnectPayment } from '../Payment/order-connect'
import { customerIdsForBuyer } from '../Visitor/identity'
import { MAX_TIP_CENTS, TIP_WINDOW_MS } from './adjustment-limits'

/**
 * The order a change is about, as the change code sees it: who may change it,
 * how it was paid, and which changes are still possible. See adjustments.ts.
 */

export type AdjustmentKind = 'tip' | 'priority' | 'items' | 'address'

export interface Buyer {
  visitorToken: unknown
  userId: number | null
}

export interface AllowedChanges {
  tip: boolean
  priority: boolean
  items: boolean
  address: boolean
}

/**
 * Who may pay for or confirm a change: the buyer, or the signed link the app
 * opened the payment page with, which names the order and its customer.
 */
export type ChangePayer = Buyer | NativePaymentGrant

export const NO_CHANGES: AllowedChanges = { tip: false, priority: false, items: false, address: false }

export type Change
  = | { kind: 'tip', tipCents: number }
    | { kind: 'priority' }
    | { kind: 'items', lines: OrderRequestLine[] }
    | { kind: 'address', deliveryAddressId?: number, deliveryAddressToken?: string, address?: DeliveryAddress }

export interface Refusal {
  ok: false
  status: 404 | 409 | 422 | 502
  reason: string
}

export interface AdjustmentQuote {
  kind: AdjustmentKind
  /** What the change adds to the total. Negative when it makes the order cheaper. */
  amountCents: number
  /** Signed changes to the buyer's bill when adding food. */
  breakdown?: { key: 'items' | 'discount' | 'service' | 'delivery' | 'priority' | 'tax', cents: number }[]
  /** The order as it would stand, every figure from `priceOrder`. */
  pricing: OrderPricing
  currency: string
  /** Whether the difference is a charge of its own, because the order has been paid. */
  needsPayment: boolean
  /** When it would arrive after a switch to priority. */
  arrival: ArrivalWindow | null
}

export interface PublicAdjustment {
  id: string
  kind: AdjustmentKind
  amountCents: number
  status: 'pending' | 'paid' | 'applied' | 'void'
  needsPayment: boolean
}

type PendingChange = Pick<PublicAdjustment, 'id' | 'kind' | 'amountCents'>

type PaymentState
  = | { state: 'none' }
    | { state: 'intent', intentId: string, paymentId: number }
    | { state: 'paid' }
    | { state: 'busy' }
    | { state: 'blocked' }

export interface Subject {
  order: Record<string, unknown>
  business: Record<string, unknown>
  market: Record<string, unknown> | undefined
  payment: PaymentState
  plan: Awaited<ReturnType<typeof orderConnectPayment>>
  /** A courier holds, or is being offered, this delivery. */
  courierAssigned: boolean
  /** The food has left the restaurant. */
  pickedUp: boolean
  /** A farm share's box. Its price is the share's, and is not changed here. */
  share: boolean
}

export interface Priced {
  ok: true
  base: OrderPricing
  next: OrderPricing
  lines: PricedLine[]
  requested: OrderRequestLine[]
  address: DeliveryAddress | null
}

export function refuse(status: Refusal['status'], reason: string): Refusal {
  return { ok: false, status, reason }
}

/* ------------------------------------------------------------ the order -- */

async function paymentState(orderId: number): Promise<PaymentState> {
  const rows = await db.selectFrom('payments')
    .where('order_id', '=', orderId)
    .where('payment_provider', '=', 'stripe')
    .select(['id', 'transaction_id', 'status'])
    .limit(2)
    .execute() as Array<{ id: number, transaction_id: string | null, status: string }>

  if (rows.length === 0)
    return { state: 'none' }
  const row = rows[0]!
  if (rows.length > 1 || !row.transaction_id)
    return { state: 'blocked' }
  if (row.status === 'succeeded' || row.status === 'completed')
    return { state: 'paid' }
  if (row.status === 'pending')
    return { state: 'intent', intentId: row.transaction_id, paymentId: Number(row.id) }
  // The provider has the money and has not said so yet, or the payment failed
  // or was refunded. Neither is a moment to move the total.
  return row.status === 'processing' ? { state: 'busy' } : { state: 'blocked' }
}

async function subjectFor(order: Record<string, unknown>): Promise<Subject | null> {
  const orderId = Number(order.id)
  const business = await db.selectFrom('businesses').where('id', '=', Number(order.business_id)).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!business)
    return null

  const market = await db.selectFrom('markets').where('id', '=', Number(order.market_id ?? business.market_id)).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  const stops = await db.selectFrom('delivery_stops')
    .leftJoin('delivery_routes', 'delivery_routes.id', '=', 'delivery_stops.delivery_route_id')
    .where('delivery_stops.order_id', '=', orderId)
    .select(['delivery_stops.type', 'delivery_stops.status', 'delivery_routes.status as route_status'])
    .execute() as Array<{ type: string, status: string, route_status: string | null }>
  const offer = await db.selectFrom('delivery_offers').where('order_id', '=', orderId).where('status', '=', 'pending')
    .select(['id']).executeTakeFirst()
  const share = await db.selectFrom('csa_boxes').where('order_id', '=', orderId).select(['id']).executeTakeFirst()

  return {
    order,
    business,
    market,
    payment: await paymentState(orderId),
    plan: await orderConnectPayment(orderId),
    courierAssigned: Boolean(offer) || stops.some(stop => ['planned', 'active'].includes(String(stop.route_status))
      && ['pending', 'en_route', 'arrived'].includes(stop.status)),
    pickedUp: order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED'
      || stops.some(stop => stop.type === 'pickup' && stop.status === 'completed'),
    share: Boolean(share),
  }
}

/**
 * The order behind a tracking code, for the buyer who placed it.
 *
 * A stranger holding the code and a code nobody has are answered the same
 * way: the code shows where an order is, and says nothing about changing it.
 */
export async function buyerSubject(token: string, buyer: ChangePayer): Promise<Subject | null> {
  if (!token)
    return null

  const order = await db.selectFrom('orders').where('tracking_token', '=', token).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order || order.customer_id == null)
    return null

  const mine = 'customerId' in buyer
    ? Number(order.id) === buyer.orderId && Number(order.customer_id) === buyer.customerId && String(order.uuid) === buyer.uuid
    : (await customerIdsForBuyer(buyer.visitorToken, buyer.userId)).includes(Number(order.customer_id))
  return mine ? await subjectFor(order) : null
}

export async function subjectById(orderId: number): Promise<Subject | null> {
  const order = await db.selectFrom('orders').where('id', '=', orderId).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  return order ? await subjectFor(order) : null
}

export function taxInside(subject: Subject): boolean {
  return String(subject.market?.tax_mode ?? 'exclusive') === 'inclusive'
}

/**
 * Which changes this order can still take.
 *
 * `paidFor` is for a change whose charge has already been paid: the money is
 * in hand, so a tip is honoured even if the two hours ran out while the buyer
 * was typing a card number. Everything else is asked again, since a kitchen
 * that started cooking cannot un-start because a payment arrived.
 */
export function allowed(subject: Subject, now: Date, paidFor = false): AllowedChanges {
  const { order, payment, plan } = subject
  const status = String(order.status)
  const delivery = order.order_type === 'DELIVERY'
  const live = ['PENDING', 'PROCESSING', 'SHIPPED'].includes(status)

  // A table's rounds are paid on the table's bill, a farm share's box is the
  // share's price, and a payment in flight or in doubt is no time to move a total.
  if (order.tab_id != null || order.table_id != null || subject.share || status === 'CANCELLED' || status === 'REFUNDED'
    || payment.state === 'busy' || payment.state === 'blocked' || (plan && !isDestinationChargePlan(plan)))
    return NO_CHANGES

  // The restaurant of a paid destination charge has already been sent its
  // share. A change may not move that share: there is no second transfer here
  // to carry the difference, and inventing one is how a ledger stops matching.
  const merchantPaid = payment.state === 'paid' && Boolean(plan)
  const movesTaxInsideShare = merchantPaid && taxInside(subject)

  const delivered = (parseSqlDateTime(order.delivered_at) ?? parseSqlDateTime(order.updated_at) ?? parseSqlDateTime(order.created_at))?.valueOf() ?? 0
  const tipOpen = status !== 'DELIVERED' || paidFor || now.valueOf() - delivered <= TIP_WINDOW_MS

  return {
    tip: delivery && (live || status === 'OUT_FOR_DELIVERY' || status === 'DELIVERED') && tipOpen
      && Number(order.tip_amount ?? 0) < MAX_TIP_CENTS,
    priority: delivery && live && !subject.pickedUp && order.scheduled_for == null
      && String(order.delivery_speed ?? 'standard') !== 'priority' && !movesTaxInsideShare,
    items: status === 'PENDING' && (delivery || order.order_type === 'PICKUP') && !merchantPaid,
    address: delivery && live && !subject.pickedUp && !subject.courierAssigned && !movesTaxInsideShare,
  }
}

/** What the buyer can change or still pay for from their tracking page. */
export async function trackingChangesFor(orderId: number, now = new Date()): Promise<{ changes: AllowedChanges, pendingChanges: PendingChange[] }> {
  const subject = await subjectById(orderId)
  const changes = subject ? allowed(subject, now) : NO_CHANGES
  if (subject?.payment.state !== 'paid' || !Object.values(changes).some(Boolean))
    return { changes, pendingChanges: [] }

  const pending = await db.selectFrom('order_adjustments').where('order_id', '=', orderId)
    .where('status', '=', 'pending').orderBy('id').select(['uuid', 'kind', 'amount_cents']).execute()
  const pendingChanges = (pending as Pick<AdjustmentRow, 'uuid' | 'kind' | 'amount_cents'>[])
    .filter(row => changes[row.kind])
    .map(row => ({ id: row.uuid, kind: row.kind, amountCents: row.amount_cents }))
  return { changes, pendingChanges }
}

/* -------------------------------------------------------------- paying -- */

export interface AdjustmentRow {
  id: number
  uuid: string
  order_id: number
  kind: AdjustmentKind
  amount_cents: number
  payload: string
  status: PublicAdjustment['status']
  payment_reference: string
}
