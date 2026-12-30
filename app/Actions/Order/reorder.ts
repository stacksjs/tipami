import { db } from '@stacksjs/database/runtime'
import { recentReorderItems, reorderBusiness } from '../../Queries/Order/reorder'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { t } from '../Locale/translate'
import { customerIdsForBuyer } from '../Visitor/identity'
import { menuAvailability } from './menu-availability'
import { MAX_GROUP_SELECTIONS } from './order-limits'
import { prepareLinePricing } from './place'
import { lineTotalCents } from './pricing'

/**
 * One-tap "Order Again" cart reconstruction.
 *
 * Reads a buyer's past order lines and modifier selections, re-validates live
 * menu availability, prices, and time windows, and returns a clean ready-to-
 * checkout basket alongside any items that are currently unavailable.
 */

export interface ReorderLine {
  productId: number
  name: string
  quantity: number
  /** Current per-portion price including selected extras. */
  unitPriceCents: number
  modifierIds: number[]
  modifierNames: string[]
  notes: string
}

export interface ReorderCart {
  ok: true
  sourceOrderId: number
  businessSlug: string
  businessName: string
  currency: string
  /** A table order has no pickup or delivery preference to repeat. */
  fulfilment?: 'delivery' | 'pickup'
  lines: ReorderLine[]
  unavailableItems: Array<{ name: string, reason: string }>
  estimatedSubtotalCents: number
}

export type ReorderResult = ReorderCart | { ok: false, status: 403 | 404 | 409, reason: string }

export async function buildReorderCart(
  orderId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  now = new Date(),
): Promise<ReorderResult> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: t('refusals.reorder_sign_in') }

  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }
  if (!customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: t('refusals.reorder_other') }

  const [business] = await reorderBusiness(Number(order.business_id), now.toISOString())

  if (!business)
    return { ok: false, status: 409, reason: t('refusals.reorder_closed') }

  const rawItems = await db.selectFrom('order_items')
    .where('order_id', '=', orderId)
    .orderBy('id')
    .select(['id', 'product_id', 'product_name', 'quantity', 'special_instructions'])
    .execute() as Array<{ id: number, product_id: number | null, product_name: string | null, quantity: number, special_instructions: string | null }>

  if (rawItems.length === 0)
    return { ok: false, status: 409, reason: t('refusals.reorder_empty') }

  const businessId = Number(business.id)
  const modifiers = await db.selectFrom('order_item_modifiers')
    .where('order_item_id', 'in', rawItems.map(item => item.id))
    .orderBy('id')
    .select(['order_item_id', 'modifier_id', 'quantity'])
    .execute()
  const byItem = new Map<number, number[]>()
  const invalidItems = new Set<number>()
  for (const modifier of modifiers) {
    const itemId = Number(modifier.order_item_id)
    const ids = byItem.get(itemId) ?? []
    // A missing option must fail the line's validation, even in an optional group.
    const count = Number(modifier.quantity)
    if (modifier.modifier_id == null || !Number.isSafeInteger(count) || count < 1 || count > MAX_GROUP_SELECTIONS) {
      invalidItems.add(itemId)
      continue
    }
    ids.push(...Array.from({ length: count }, () => Number(modifier.modifier_id)))
    byItem.set(itemId, ids)
  }

  const requested = rawItems.map(item => ({
    productId: Number(item.product_id),
    quantity: Number(item.quantity),
    invalid: invalidItems.has(Number(item.id)),
    modifierIds: byItem.get(Number(item.id)) ?? [],
    notes: String(item.special_instructions ?? ''),
    name: String(item.product_name ?? 'Menu item'),
  }))
  const availability = await menuAvailability(businessId, localTime(now, marketTimezone(business.timezone)))
  const price = await prepareLinePricing(businessId, requested, availability.available)
  const lines: ReorderLine[] = []
  const unavailableItems: Array<{ name: string, reason: string }> = []
  let estimatedSubtotalCents = 0
  for (const item of requested) {
    const priced = item.invalid ? { reason: t('order_errors.option_unavailable') } : price(item)
    if ('reason' in priced) {
      unavailableItems.push({ name: item.name, reason: priced.reason })
      continue
    }
    const total = lineTotalCents(priced)
    lines.push({
      productId: item.productId,
      name: priced.name,
      quantity: priced.quantity,
      unitPriceCents: total / priced.quantity,
      modifierIds: item.modifierIds,
      modifierNames: priced.modifiers.flatMap(option => Array.from({ length: option.quantity }, () => option.name)),
      notes: item.notes,
    })
    estimatedSubtotalCents += total
  }

  if (lines.length === 0)
    return { ok: false, status: 409, reason: t('refusals.reorder_unavailable') }

  return {
    ok: true,
    sourceOrderId: orderId,
    businessSlug: String(business.slug),
    businessName: String(business.name),
    currency: String(business.currency ?? 'usd'),
    fulfilment: order.order_type === 'PICKUP' ? 'pickup' : order.order_type === 'DELIVERY' ? 'delivery' : undefined,
    lines,
    unavailableItems,
    estimatedSubtotalCents,
  }
}

interface ReorderShortcut {
  orderId: number
  businessSlug: string
  businessName: string
  totalCents: number
  currency: string
  itemSummary: string
  placedAt: string | null
}

export async function recentReorderShortcuts(
  buyer: { visitorToken: unknown, userId: number | null },
  limit = 4,
): Promise<ReorderShortcut[]> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return []

  // Limit distinct restaurants, then rank only the lines of the chosen orders.
  const take = Number.isSafeInteger(limit) ? Math.max(1, Math.min(12, limit)) : 4
  const rows = await recentReorderItems(customerIds, new Date().toISOString(), take)

  const shortcuts = new Map<number, ReorderShortcut>()
  for (const row of rows) {
    const orderId = Number(row.id)
    const summary = `${row.quantity}x ${row.product_name ?? 'Item'}`
    const existing = shortcuts.get(orderId)
    if (existing)
      existing.itemSummary += `, ${summary}`
    else
      shortcuts.set(orderId, {
        orderId,
        businessSlug: String(row.slug),
        businessName: String(row.name),
        totalCents: Number(row.total_amount ?? 0),
        currency: String(row.currency ?? 'usd'),
        itemSummary: summary,
        placedAt: row.created_at ? String(row.created_at) : null,
      })
  }
  return [...shortcuts.values()]
}
