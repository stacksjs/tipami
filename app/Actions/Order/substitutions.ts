import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'
import { publishTrackingChange } from './tracking-stream'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'

/**
 * Kitchen out-of-stock substitution and single-item removal flow.
 *
 * Instead of cancelling an entire order when one dish runs out mid-rush,
 * the kitchen proposes a replacement item (or removes that single line) and
 * the buyer accepts or declines directly from live tracking.
 */

export interface OrderSubstitutionRecord {
  id: number
  uuid: string
  orderId: number
  orderItemId: number
  replacementProductId: number | null
  replacementName: string
  deltaCents: number
  status: 'proposed' | 'accepted' | 'removed' | 'declined'
  note: string
  createdAt: string | null
}

function shape(row: Record<string, unknown>): OrderSubstitutionRecord {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    orderId: Number(row.order_id),
    orderItemId: Number(row.order_item_id),
    replacementProductId: row.replacement_product_id == null ? null : Number(row.replacement_product_id),
    replacementName: String(row.replacement_name ?? ''),
    deltaCents: Number(row.delta_cents ?? 0),
    status: String(row.status ?? 'proposed') as OrderSubstitutionRecord['status'],
    note: String(row.note ?? ''),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

export async function orderSubstitutionsFor(orderId: number): Promise<OrderSubstitutionRecord[]> {
  const rows = await db.selectFrom('order_substitutions')
    .where('order_id', '=', orderId)
    .orderBy('id', 'desc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>
  return rows.map(shape)
}

export async function proposeSubstitution(input: {
  businessSlug: string
  orderId: number
  orderItemId: number
  replacementProductId?: number | null
  note?: string
}): Promise<{ ok: true, substitution: OrderSubstitutionRecord } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', input.businessSlug)
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!business)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const order = await db.selectFrom('orders')
    .where('id', '=', input.orderId)
    .where('business_id', '=', business.id)
    .select(['id', 'status', 'customer_id', 'tracking_token'])
    .executeTakeFirst() as { id: number, status: string, customer_id: number | null, tracking_token: string } | undefined
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!['PENDING', 'PROCESSING'].includes(String(order.status)))
    return { ok: false, status: 409, reason: 'Substitutions can only be proposed before the order is packed.' }

  const item = await db.selectFrom('order_items')
    .where('id', '=', input.orderItemId)
    .where('order_id', '=', order.id)
    .select(['id', 'product_name', 'price', 'quantity'])
    .executeTakeFirst() as { id: number, product_name: string | null, price: number, quantity: number } | undefined
  if (!item)
    return { ok: false, status: 404, reason: 'Order item not found.' }

  const originalTotal = Number(item.price ?? 0) * Math.max(1, Number(item.quantity ?? 1))
  let replacementId: number | null = null
  let replacementName = ''
  let replacementTotal = 0

  if (input.replacementProductId) {
    const replacement = await db.selectFrom('products')
      .where('id', '=', Number(input.replacementProductId))
      .where('business_id', '=', business.id)
      .where('is_available', '=', 1)
      .where('archived_at', 'is', null)
      .select(['id', 'name', 'price'])
      .executeTakeFirst() as { id: number, name: string, price: number } | undefined
    if (!replacement)
      return { ok: false, status: 422, reason: 'Replacement dish is not available.' }
    replacementId = Number(replacement.id)
    replacementName = String(replacement.name)
    replacementTotal = Number(replacement.price ?? 0) * Math.max(1, Number(item.quantity ?? 1))
  }

  const deltaCents = replacementTotal - originalTotal
  if (replacementId !== null && deltaCents > 0)
    return { ok: false, status: 422, reason: 'Replacement dish must be the same price or less than the original item.' }

  const uuid = crypto.randomUUID()

  const created = await db.transaction(async () => {
    const existing = await db.selectFrom('order_substitutions')
      .where('order_id', '=', order.id)
      .where('order_item_id', '=', item.id)
      .where('status', 'in', ['proposed', 'accepted', 'removed'])
      .select(['id'])
      .executeTakeFirst()
    if (existing)
      return { ok: false as const, status: 409 as const, reason: 'A substitution is already active or resolved for this item.' }

    await db.insertInto('order_substitutions').values({
      uuid,
      order_id: order.id,
      order_item_id: item.id,
      replacement_product_id: replacementId,
      replacement_name: replacementName,
      delta_cents: deltaCents,
      status: 'proposed',
      note: String(input.note ?? '').trim().slice(0, 300),
    } as never).executeTakeFirst()

    const inserted = await db.selectFrom('order_substitutions').where('uuid', '=', uuid).selectAll().executeTakeFirst() as Record<string, unknown>
    return { ok: true as const, row: inserted }
  }, sqliteWriteOptions())

  if (!created.ok)
    return created
  const row = created.row

  await publishTrackingChange(order.id)
  await notifyBuyerOrderMilestone({
    orderId: order.id,
    customerId: order.customer_id,
    trackingToken: String(order.tracking_token ?? ''),
    businessName: business.name,
    stage: `sub_${uuid.slice(0, 8)}`,
    headline: replacementName ? `${business.name} proposed a swap` : `${business.name} is out of an item`,
    detail: replacementName
      ? `Replace ${item.product_name ?? 'item'} with ${replacementName}? Confirm on your tracking page.`
      : `${item.product_name ?? 'An item'} is sold out. Confirm removal for an instant credit.`,
  })

  return { ok: true, substitution: shape(row) }
}

export async function respondToSubstitution(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  substitutionUuid: string,
  accept: boolean,
): Promise<{ ok: true, substitution: OrderSubstitutionRecord, creditIssuedCents: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const order = await db.selectFrom('orders')
    .where('tracking_token', '=', trackingToken)
    .select(['id', 'customer_id', 'currency', 'business_id', 'status'])
    .executeTakeFirst() as { id: number, customer_id: number | null, currency: string, business_id: number, status: string } | undefined
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!['PENDING', 'PROCESSING'].includes(String(order.status)))
    return { ok: false, status: 409, reason: 'Substitutions can no longer be answered for this order.' }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: 'Only the buyer can respond to a substitution.' }

  const result = await db.transaction(async () => {
    const currentOrder = await db.selectFrom('orders')
      .where('id', '=', order.id)
      .select(['id', 'status', 'order_type', 'requires_checkout_payment', 'checkout_wallet_cents', 'tab_id', 'subtotal_cents', 'total_amount', 'currency', 'business_id', 'customer_id'])
      .executeTakeFirst() as Record<string, unknown> | undefined
    if (!currentOrder || !['PENDING', 'PROCESSING'].includes(String(currentOrder.status)))
      return { ok: false as const, status: 409 as const, reason: 'Substitutions can no longer be answered for this order.' }

    const sub = await db.selectFrom('order_substitutions')
      .where('uuid', '=', substitutionUuid)
      .where('order_id', '=', order.id)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined
    if (!sub)
      return { ok: false as const, status: 404 as const, reason: 'Substitution request not found.' }
    if (sub.status !== 'proposed')
      return { ok: false as const, status: 409 as const, reason: 'This substitution has already been answered.' }

    const item = await db.selectFrom('order_items')
      .where('id', '=', Number(sub.order_item_id))
      .select(['id', 'price', 'quantity'])
      .executeTakeFirst() as { id: number, price: number, quantity: number } | undefined

    let deltaRefundCents = 0
    const nextStatus = accept
      ? (sub.replacement_product_id ? 'accepted' : 'removed')
      : 'declined'

    if (accept && sub.replacement_product_id) {
      const qty = Math.max(1, Number(item?.quantity ?? 1))
      const nextUnitPrice = item && Number(sub.delta_cents) < 0
        ? Math.max(0, Number(item.price) - Math.round(Math.abs(Number(sub.delta_cents)) / qty))
        : item?.price
      await db.updateTable('order_items').set({
        product_id: Number(sub.replacement_product_id),
        product_name: String(sub.replacement_name),
        ...(nextUnitPrice !== undefined ? { price: nextUnitPrice } : {}),
      } as never).where('id', '=', Number(sub.order_item_id)).execute()

      if (Number(sub.delta_cents) < 0)
        deltaRefundCents = Math.abs(Number(sub.delta_cents))
    }
    else if (accept && !sub.replacement_product_id) {
      deltaRefundCents = Math.abs(Number(sub.delta_cents))
      if (item) {
        await db.updateTable('order_items').set({
          price: 0,
        } as never).where('id', '=', Number(sub.order_item_id)).execute()
      }
    }

    let isUnpaid = false
    const orderType = String(currentOrder.order_type ?? '')
    const requiresCheckout = Number(currentOrder.requires_checkout_payment ?? 0) === 1
    if (orderType === 'DINE_IN' || requiresCheckout) {
      const settledPayment = await db.selectFrom('payments')
        .where('order_id', '=', order.id)
        .where('status', 'in', ['succeeded', 'completed', 'paid'])
        .select(['id'])
        .executeTakeFirst()
      let tabPaid = false
      if (!settledPayment && orderType === 'DINE_IN' && currentOrder.tab_id != null) {
        const tab = await db.selectFrom('dine_tabs')
          .where('id', '=', Number(currentOrder.tab_id))
          .select(['status'])
          .executeTakeFirst() as { status?: string } | undefined
        tabPaid = String(tab?.status ?? '') === 'paid'
      }
      isUnpaid = !settledPayment && !tabPaid && Number(currentOrder.checkout_wallet_cents ?? 0) <= 0
    }

    let creditIssuedCents = 0
    if (deltaRefundCents > 0) {
      if (isUnpaid) {
        await db.updateTable('orders').set({
          subtotal_cents: Math.max(0, Number(currentOrder.subtotal_cents ?? 0) - deltaRefundCents),
          total_amount: Math.max(0, Number(currentOrder.total_amount ?? 0) - deltaRefundCents),
          updated_at: new Date().toISOString(),
        } as never).where('id', '=', order.id).execute()
      }
      else {
        creditIssuedCents = deltaRefundCents
        await db.insertInto('store_credits').values({
          uuid: crypto.randomUUID(),
          customer_id: Number(order.customer_id),
          business_id: null,
          amount_cents: creditIssuedCents,
          currency: String(order.currency ?? 'usd'),
          reason: `Order #${order.id} item substitution credit`,
          order_id: order.id,
        } as never).executeTakeFirst()

        await db.insertInto('ledger_entries').values({
          uuid: crypto.randomUUID(),
          order_id: order.id,
          party_type: 'business',
          party_id: Number(order.business_id),
          kind: 'adjustment',
          amount_cents: -creditIssuedCents,
          currency: String(order.currency ?? 'usd'),
          description: `Item substitution credit (${nextStatus})`,
          external_reference: `substitution:${Number(sub.id)}`,
        } as never).executeTakeFirst()
      }
    }

    await db.updateTable('order_substitutions').set({
      status: nextStatus,
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', Number(sub.id)).execute()

    const updated = await db.selectFrom('order_substitutions').where('id', '=', Number(sub.id)).selectAll().executeTakeFirst() as Record<string, unknown>
    return { ok: true as const, substitution: shape(updated), creditIssuedCents }
  }, sqliteWriteOptions())

  if (result.ok)
    await publishTrackingChange(order.id)

  return result
}
