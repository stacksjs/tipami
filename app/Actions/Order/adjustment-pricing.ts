import type { DeliveryAddress } from '../Customer/address-registry'
import type { OrderRequestLine } from './place'
import type { Discount, PricedLine, Pricing, PricingInput } from './pricing'
import { db, parseSqlDateTime } from '@stacksjs/database'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { getMarketplaceConfig } from '../Config/marketplace'
import { validAddressPoint } from '../Customer/address-registry'
import { distanceToDestination, resolveDeliveryAddress } from '../Customer/delivery-destination'
import { t } from '../Locale/translate'
import { activePass } from '../Loyalty/membership-pass'
import { orderLoyaltyDiscount } from '../Loyalty/order-redemptions'
import { MIN_STRIPE_CHARGE_CENTS } from '../Payment/sandbox'
import { MAX_ADDED_LINES, MAX_TIP_CENTS, MIN_TIP_CENTS } from './adjustment-limits'
import { arrivalWindow, firstEstimateMinutes } from './arrival-window'
import { orderLedgerShares } from './ledger-shares'
import { menuAvailability } from './menu-availability'
import { kitchenPrepMinutes } from './order-times'
import { priceLines } from './place'
import { platformFeePercent, priceOrder } from './pricing'
import type { AdjustmentQuote, Buyer, Change, Priced, Refusal, Subject } from './adjustment-subject'
import { allowed, buyerSubject, refuse, taxInside } from './adjustment-subject'

/**
 * Pricing a change: the order priced again as stored, then with the change,
 * and whether the difference is one this order can take. See adjustments.ts.
 */

/* ------------------------------------------------------------ the price -- */

async function storedLines(orderId: number): Promise<PricedLine[]> {
  const rows = await db.selectFrom('order_items').where('order_id', '=', orderId).orderBy('id')
    .select(['product_id', 'product_name', 'quantity', 'price']).execute() as Array<Record<string, unknown>>

  // A stored line's price already has its options folded in, copied from the
  // menu the day it was ordered. It is priced as it was sold, not as the menu
  // reads today.
  return rows.map(row => ({
    productId: Number(row.product_id ?? 0),
    name: String(row.product_name ?? ''),
    unitPriceCents: Number(row.price ?? 0),
    quantity: Number(row.quantity ?? 1),
    modifiers: [],
  }))
}

async function storedDiscount(order: Record<string, unknown>, loyaltyDiscountCents: number): Promise<Discount | null> {
  if (order.coupon_id != null) {
    const coupon = await db.selectFrom('coupons').where('id', '=', Number(order.coupon_id))
      .select(['discount_type', 'discount_value', 'max_discount_amount']).executeTakeFirst() as Record<string, unknown> | undefined
    if (coupon) {
      return {
        type: coupon.discount_type === 'percentage' ? 'percentage' : 'fixed_amount',
        value: Number(coupon.discount_value ?? 0),
        maxCents: coupon.max_discount_amount == null ? null : Number(coupon.max_discount_amount),
      }
    }
  }

  const taken = Number(order.discount_amount ?? 0) - loyaltyDiscountCents
  return taken > 0 ? { type: 'fixed_amount', value: taken } : null
}

function fulfilmentOf(order: Record<string, unknown>): string {
  return String(order.order_type ?? '').toLowerCase()
}

/** Everything `priceOrder` needs to price the order as it stands today. */
async function storedInput(subject: Subject): Promise<PricingInput | null> {
  const { order, business, market } = subject
  let distanceMeters = 0

  if (order.order_type === 'DELIVERY') {
    const destination = { latitude: order.delivery_latitude, longitude: order.delivery_longitude }
    const distance = validAddressPoint(destination) ? distanceToDestination(business, destination) : null
    if (distance === null)
      return null
    distanceMeters = distance
  }

  const loyaltyDiscountCents = await orderLoyaltyDiscount(Number(order.id))
  const lines = await storedLines(Number(order.id))
  const discount = await storedDiscount(order, loyaltyDiscountCents)
  const baseInput: PricingInput = {
    lines,
    fulfilment: fulfilmentOf(order),
    distanceMeters,
    taxRatePercent: Number(market?.default_tax_rate ?? 0),
    taxMode: taxInside(subject) ? 'inclusive' : 'exclusive',
    platformFeePercent: platformFeePercent(),
    tipCents: Number(order.tip_amount ?? 0),
    merchantDelivery: Number(order.merchant_delivery) === 1,
    deliverySpeed: order.delivery_speed === 'priority' ? 'priority' : 'standard',
    storeTipCents: Number(order.store_tip_cents ?? 0),
    discount,
    loyaltyDiscountCents,
  }

  // Account for item-level deals or membership pass fee waivers that applied when
  // the order was originally placed so `reproduces()` does not spuriously 409.
  const baseline = priceOrder(baseInput)
  const storedDiscountCents = Number(order.discount_amount ?? 0)
  if (storedDiscountCents > baseline.discountCents)
    baseInput.itemDealsDiscountCents = storedDiscountCents - baseline.discountCents

  const recordedWaiverCents = Number(order.membership_waived_cents ?? 0)
  if ((order.customer_id != null || recordedWaiverCents > 0) && (
    recordedWaiverCents > 0
    || Number(order.delivery_fee ?? 0) < baseline.deliveryFeeCents
    || Number(order.service_fee_cents ?? 0) < baseline.serviceFeeCents
    || Number(order.priority_fee_cents ?? 0) < baseline.priorityFeeCents
  )) {
    let passUserId: number | null = null
    if (order.customer_id != null) {
      const customer = await db.selectFrom('customers')
        .where('id', '=', Number(order.customer_id))
        .select(['user_id'])
        .executeTakeFirst() as { user_id?: number | null } | undefined
      passUserId = customer?.user_id != null ? Number(customer.user_id) : null
    }
    // The pass that priced the order is the one current when it was placed.
    // An order that recorded a waiver keeps it even if the pass has lapsed since.
    const placedAt = parseSqlDateTime(order.created_at)?.valueOf() ?? Date.now()
    const pass = passUserId ? await activePass(passUserId, placedAt) : null
    if (pass || recordedWaiverCents > 0) {
      const cfg = await getMarketplaceConfig()
      const waiveServiceFee = pass ? pass.waiveServiceFee : (baseline.serviceFeeCents === 0 || Number(order.service_fee_cents ?? 0) < baseline.serviceFeeCents)
      const waivePriorityFee = pass ? pass.waivePriorityFee : (baseline.priorityFeeCents === 0 || Number(order.priority_fee_cents ?? 0) < baseline.priorityFeeCents)
      baseInput.passWaiver = {
        active: true,
        minOrderCents: Math.min(cfg.membershipPass.minOrderCents, baseline.subtotalCents),
        waiveServiceFee,
        serviceFeeDiscountPercent: cfg.membershipPass.serviceFeeDiscountPercent,
        waivePriorityFee,
      }
    }
  }

  return baseInput
}

/**
 * Whether pricing the order again gives what was written when it was placed.
 *
 * If it does not, something this file cannot see has moved since (a tax rate,
 * a fee, the restaurant's position), and a difference taken from two prices
 * that disagree about the past would charge for that as well as for the
 * change. The order is left alone.
 */
function reproduces(pricing: Pricing, order: Record<string, unknown>): boolean {
  return pricing.subtotalCents === Number(order.subtotal_cents ?? 0)
    && pricing.discountCents === Number(order.discount_amount ?? 0)
    && pricing.taxCents === Number(order.tax_amount ?? 0)
    && pricing.deliveryFeeCents === Number(order.delivery_fee ?? 0)
    && pricing.priorityFeeCents === Number(order.priority_fee_cents ?? 0)
    && pricing.serviceFeeCents === Number(order.service_fee_cents ?? 0)
    && pricing.tipCents === Number(order.tip_amount ?? 0)
    && pricing.storeTipCents === Number(order.store_tip_cents ?? 0)
    && pricing.totalCents === Number(order.total_amount ?? 0)
}

export function readChange(body: any): Change | null {
  const kind = String(body?.kind ?? '')

  if (kind === 'tip') {
    const tipCents = Math.round(Number(body?.tipCents))
    return Number.isSafeInteger(tipCents) ? { kind, tipCents } : null
  }
  if (kind === 'priority')
    return { kind }
  if (kind === 'items') {
    const raw = Array.isArray(body?.lines) ? body.lines : []
    if (raw.length < 1 || raw.length > MAX_ADDED_LINES)
      return null
    const lines = (raw as any[]).map(line => ({
      productId: Number(line?.productId),
      quantity: Number(line?.quantity ?? 1),
      modifierIds: Array.isArray(line?.modifierIds) ? line.modifierIds.map(Number).filter(Number.isFinite) : [],
      notes: typeof line?.notes === 'string' ? line.notes.slice(0, 300) : '',
    }))
    return lines.every(line => Number.isFinite(line.productId)) ? { kind, lines } : null
  }
  if (kind === 'address') {
    const id = Number(body?.deliveryAddressId)
    const stored = body?.address
    return {
      kind,
      deliveryAddressId: Number.isSafeInteger(id) && id > 0 ? id : undefined,
      deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
      // Only ever read back from a change this file stored itself.
      ...(stored && validAddressPoint(stored) ? { address: stored as DeliveryAddress } : {}),
    }
  }
  return null
}

/** What a change is kept as until it is paid for: enough to make it again, and nothing a request can widen. */
export function storedChange(change: Change, priced: Priced): Record<string, unknown> {
  if (change.kind === 'tip')
    return { kind: 'tip', tipCents: change.tipCents }
  if (change.kind === 'items')
    return { kind: 'items', lines: change.lines }
  if (change.kind === 'address')
    return { kind: 'address', address: priced.address }
  return { kind: 'priority' }
}

/**
 * Price the order as it stands, and as it would stand with the change.
 *
 * The request names a change and nothing about what it costs. The lines of an
 * addition are looked up and validated by the same code that prices a new
 * order, and an address is one the address check confirmed, exactly as at
 * checkout.
 */
export async function price(subject: Subject, change: Change, buyer: Buyer | null, now: Date): Promise<Priced | Refusal> {
  const { order, business, market } = subject
  const input = await storedInput(subject)
  const base = input && priceOrder(input)
  if (!input || !base || !reproduces(base, order))
    return refuse(409, t('order_changes.cannot_reprice'))

  let next: PricingInput = input
  let lines: PricedLine[] = []
  let requested: OrderRequestLine[] = []
  let address: DeliveryAddress | null = null

  if (change.kind === 'tip') {
    if (change.tipCents < MIN_TIP_CENTS || change.tipCents > MAX_TIP_CENTS || base.tipCents + change.tipCents > MAX_TIP_CENTS)
      return refuse(422, t('order_changes.tip_invalid'))
    next = { ...input, tipCents: base.tipCents + change.tipCents }
  }
  else if (change.kind === 'priority') {
    next = { ...input, deliverySpeed: 'priority' }
  }
  else if (change.kind === 'items') {
    const serviceTime = parseSqlDateTime(order.scheduled_for) ?? now
    const availability = await menuAvailability(Number(business.id), localTime(serviceTime, marketTimezone(market?.timezone)))
    const added = await priceLines(Number(business.id), change.lines, availability.available)
    if ('reason' in added)
      return refuse(422, added.reason)
    lines = added.lines
    requested = change.lines
    next = { ...input, lines: [...input.lines, ...lines] }
  }
  else {
    const marketSlug = String(market?.slug ?? '')
    if (Number(market?.is_active) !== 1 || !marketSlug)
      return refuse(422, t('checkout.address_lookup_unavailable'))

    // A change that was paid for carries the address it was confirmed with.
    // Anything from a request goes through the same confirmation as checkout.
    address = change.address ?? (buyer
      ? await resolveDeliveryAddress({
          deliveryAddressId: change.deliveryAddressId,
          deliveryAddressToken: change.deliveryAddressToken,
          userId: buyer.userId,
          visitorToken: buyer.visitorToken,
        }, marketSlug)
      : null)
    if (!address)
      return refuse(422, t('checkout.address_unconfirmed'))

    const distance = distanceToDestination(business, address)
    if (distance === null)
      return refuse(422, t('checkout.address_lookup_unavailable'))
    if (distance > Number(business.delivery_radius_meters ?? 0))
      return refuse(422, t('checkout.address_outside_delivery', { business: String(business.name) }))
    next = { ...input, distanceMeters: distance }
  }

  return { ok: true, base, next: priceOrder(next), lines, requested, address }
}

/**
 * An unpaid order with one stored line at another unit price: a cheaper dish
 * in its place, or 0 for a dish left out. Null when the order cannot be priced
 * again, or already costs less than it would with the change.
 */
export async function priceWithLineAt(subject: Subject, orderItemId: number, unitPriceCents: number): Promise<Priced | null> {
  const input = await storedInput(subject)
  const base = input && priceOrder(input)
  if (!input || !base || !reproduces(base, subject.order))
    return null
  // `storedLines` reads the lines in this order.
  const ids = await db.selectFrom('order_items').where('order_id', '=', Number(subject.order.id)).orderBy('id').select(['id']).execute() as Array<{ id: number }>
  const index = ids.findIndex(row => Number(row.id) === orderItemId)
  if (index < 0)
    return null
  const lines = input.lines.map((line, at) => at === index ? { ...line, unitPriceCents } : line)
  return { ok: true, base, next: priceOrder({ ...input, lines }), lines: [], requested: [], address: null }
}

export function merchantShare(pricing: Pricing): number {
  return orderLedgerShares(pricing).reduce((total, row) => total + (row.partyType === 'business' ? row.cents : 0), 0)
}

/* -------------------------------------------------------------- asking -- */

export function quoteOf(subject: Subject, change: Change, priced: Priced, now: Date): AdjustmentQuote {
  const { order, business } = subject
  const amountCents = priced.next.totalCents - priced.base.totalCents

  const breakdown: AdjustmentQuote['breakdown'] = []
  if (change.kind === 'items') {
    const { base, next } = priced
    breakdown.push(
      { key: 'items', cents: next.subtotalCents - base.subtotalCents },
      { key: 'discount', cents: base.discountCents - next.discountCents },
      { key: 'service', cents: next.serviceFeeCents - base.serviceFeeCents },
      { key: 'delivery', cents: (next.deliveryFeeCents - next.priorityFeeCents) - (base.deliveryFeeCents - base.priorityFeeCents) },
      { key: 'priority', cents: next.priorityFeeCents - base.priorityFeeCents },
    )
    // Inclusive tax is already in the menu prices and fees above.
    if (next.taxMode === 'exclusive')
      breakdown.push({ key: 'tax', cents: next.taxCents - base.taxCents })
  }

  return {
    kind: change.kind,
    amountCents,
    ...(change.kind === 'items' ? { breakdown: breakdown.filter(row => row.cents !== 0) } : {}),
    pricing: priced.next,
    currency: String(order.currency ?? 'usd'),
    needsPayment: subject.payment.state === 'paid' && amountCents > 0,
    arrival: change.kind === 'priority'
      ? arrivalWindow({
          orderType: 'DELIVERY',
          placedAt: order.created_at,
          estimatedMinutes: firstEstimateMinutes(kitchenPrepMinutes(business), 'delivery', 'priority'),
          scheduledFor: null,
          etaAt: null,
          now,
        })
      : null,
  }
}

export type Considered = { ok: true, subject: Subject, change: Change, priced: Priced } | Refusal

/** Everything short of writing: is it this buyer's, is it still possible, and what would it cost. */
export async function consider(token: string, buyer: Buyer, body: any, now: Date): Promise<Considered> {
  const subject = await buyerSubject(token, buyer)
  if (!subject)
    return refuse(404, t('order_changes.missing'))

  const change = readChange(body)
  if (!change)
    return refuse(422, t('order_changes.invalid'))
  // A stored address is only ever read from this file's own records.
  if (change.kind === 'address')
    delete change.address

  if (!allowed(subject, now)[change.kind])
    return refuse(409, t('order_changes.no_longer_possible'))

  const priced = await price(subject, change, buyer, now)
  if (!priced.ok)
    return priced

  const difference = priced.next.totalCents - priced.base.totalCents
  if (subject.payment.state === 'paid') {
    // What was paid cannot be un-paid from here: a cheaper order would be a
    // refund of part of a charge, which belongs to the refund code and its
    // checks, not to an edit.
    if (difference < 0)
      return refuse(409, t('order_changes.would_refund'))
    if (difference > 0 && difference < MIN_STRIPE_CHARGE_CENTS)
      return refuse(409, t('order_changes.too_small'))
    if (subject.plan && merchantShare(priced.next) !== merchantShare(priced.base))
      return refuse(409, t('order_changes.merchant_paid'))
  }
  else if (Number(subject.order.requires_checkout_payment) === 1
    && priced.next.totalCents > 0 && priced.next.totalCents < MIN_STRIPE_CHARGE_CENTS) {
    return refuse(422, t('checkout.card_minimum'))
  }

  // The buyer agreed to a figure. If the menu or a fee moved after they were
  // shown it, they are shown the new one before anything is written or charged.
  const expected = body?.expectedCents
  if (expected !== undefined && expected !== null && Number(expected) !== difference)
    return refuse(409, t('order_changes.price_changed'))

  return { ok: true, subject, change, priced }
}
