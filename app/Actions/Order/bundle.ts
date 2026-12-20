import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { distanceInMeters } from '../Business/geo'
import { ledgerDescription } from '../Money/entry-description'
import { customerIdsForBuyer } from '../Visitor/identity'
import { orderPaymentSettled } from './settled-payment'

/**
 * A neighbourhood add-on: a second order that rides on a delivery already
 * coming to the same door, with no second delivery fee.
 *
 * The add-on is carried, not just discounted. Until the parent order is picked
 * up it is never dispatched on its own (`dispatchableOrders`); when the
 * parent's courier is assigned, or when the add-on is ready while that courier
 * has not yet collected the parent, its pickup and drop-off join the parent's
 * route (`attachBundledOrders`), so one trip carries both. If the parent is
 * cancelled, delivered or already picked up before the add-on is ready, the
 * add-on is dispatched like any other order.
 *
 * Whoever carries it is paid for it: the add-on keeps its courier delivery-fee
 * share, and Tipami funds the waived fee with a platform adjustment. The buyer
 * pays nothing for the second stop and the courier never pays for the waiver,
 * however the add-on ends up travelling.
 */

/** How close the two drop-offs must be to count as the same door. */
export const BUNDLE_MAX_DISTANCE_METERS = 150

/** How long after the parent was placed an add-on may still join it. */
export const BUNDLE_WINDOW_MINUTES = 45

/** Parent statuses in which its food has not left the kitchen, so a second pickup can still join the trip. */
export const BUNDLE_CARRIER_STATUSES = ['PENDING', 'PROCESSING', 'SHIPPED'] as const

type BundleRefusal = { ok: false, status: 403 | 404 | 409, reason: string }

export async function linkBundleAddOnOrder(
  parentOrderId: number,
  addOnOrderId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  now = Date.now(),
): Promise<{ ok: true, waivedDeliveryFeeCents: number } | BundleRefusal> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: 'Not authorized.' }

  if (!Number.isSafeInteger(parentOrderId) || !Number.isSafeInteger(addOnOrderId) || parentOrderId < 1 || addOnOrderId < 1)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (parentOrderId === addOnOrderId)
    return { ok: false, status: 409, reason: 'An order cannot be bundled with itself.' }

  return await db.transaction(async (): Promise<{ ok: true, waivedDeliveryFeeCents: number } | BundleRefusal> => {
    const columns = [
      'orders.id', 'orders.customer_id', 'orders.status', 'orders.order_type', 'orders.market_id', 'orders.currency',
      'orders.delivery_latitude', 'orders.delivery_longitude', 'orders.created_at', 'orders.delivery_fee', 'orders.total_amount',
      'orders.bundle_parent_order_id', 'orders.checkout_wallet_cents', 'orders.merchant_delivery', 'businesses.self_delivery',
    ] as const
    const [parent, addOn] = await Promise.all([parentOrderId, addOnOrderId].map(id => db.selectFrom('orders')
      .innerJoin('businesses', 'businesses.id', '=', 'orders.business_id')
      .where('orders.id', '=', id).select([...columns]).executeTakeFirst() as Promise<Record<string, unknown> | undefined>))

    if (!parent || !addOn)
      return { ok: false, status: 404, reason: 'Order not found.' }
    if (!customerIds.includes(Number(parent.customer_id)) || !customerIds.includes(Number(addOn.customer_id)))
      return { ok: false, status: 403, reason: 'Both orders must belong to the same buyer.' }
    if (String(parent.order_type) !== 'DELIVERY' || String(addOn.order_type) !== 'DELIVERY')
      return { ok: false, status: 409, reason: 'Only delivery orders can be bundled together.' }
    // A courier from the marketplace carries both, so neither may be a
    // restaurant's own delivery.
    if (Number(parent.merchant_delivery ?? parent.self_delivery) !== 0 || Number(addOn.merchant_delivery ?? addOn.self_delivery) !== 0)
      return { ok: false, status: 409, reason: 'Only marketplace deliveries can share a courier.' }
    if (!(BUNDLE_CARRIER_STATUSES as readonly string[]).includes(String(parent.status)))
      return { ok: false, status: 409, reason: 'The parent delivery has already left the neighborhood.' }
    if (parent.bundle_parent_order_id != null)
      return { ok: false, status: 409, reason: 'An add-on cannot carry another add-on.' }
    if (String(addOn.status) !== 'PENDING')
      return { ok: false, status: 409, reason: 'Only pending add-on orders can be bundled.' }
    if (addOn.bundle_parent_order_id != null)
      return { ok: false, status: 409, reason: 'This add-on order is already bundled.' }
    if (parent.market_id == null || addOn.market_id == null || Number(parent.market_id) !== Number(addOn.market_id))
      return { ok: false, status: 409, reason: 'Bundled orders must be in the same delivery market.' }
    if (String(parent.currency ?? '').toLowerCase() !== String(addOn.currency ?? '').toLowerCase())
      return { ok: false, status: 409, reason: 'Bundled orders must share the same currency.' }

    const parentDoor = point(parent)
    const addOnDoor = point(addOn)
    if (!parentDoor || !addOnDoor || distanceInMeters(parentDoor, addOnDoor) > BUNDLE_MAX_DISTANCE_METERS)
      return { ok: false, status: 409, reason: 'Bundled orders must go to the same delivery address.' }

    const placedAt = parseSqlDateTime(parent.created_at)
    if (!placedAt || now - placedAt.valueOf() > BUNDLE_WINDOW_MINUTES * 60_000)
      return { ok: false, status: 409, reason: 'The bundle window for the parent delivery has closed.' }

    // The trip the add-on joins has to be one that will happen: a parent still
    // waiting for its payment can expire and take the free stop with it.
    if (!await orderPaymentSettled(parentOrderId))
      return { ok: false, status: 409, reason: 'The parent delivery has not been paid for yet.' }

    if (Number(addOn.checkout_wallet_cents ?? 0) > 0)
      return { ok: false, status: 409, reason: 'Orders with reserved wallet credit cannot have their delivery fee altered.' }

    const activePayment = await db.selectFrom('payments')
      .where('order_id', '=', addOnOrderId)
      .where('status', 'in', ['pending', 'processing', 'succeeded', 'completed', 'paid'])
      .select(['id'])
      .executeTakeFirst()
    if (activePayment)
      return { ok: false, status: 409, reason: 'Orders with an active or paid card checkout cannot have their delivery fee altered.' }

    const waived = Math.max(0, Number(addOn.delivery_fee ?? 0))
    const nextTotal = Math.max(0, Number(addOn.total_amount ?? 0) - waived)

    await db.updateTable('orders').set({
      bundle_parent_order_id: parentOrderId,
      delivery_fee: 0,
      total_amount: nextTotal,
    } as never).where('id', '=', addOnOrderId).execute()

    if (waived > 0) {
      // The courier's delivery-fee share stays: whoever carries the add-on is
      // paid for the stop. Tipami funds what the buyer no longer pays.
      await db.insertInto('ledger_entries').values({
        uuid: crypto.randomUUID(),
        order_id: addOnOrderId,
        party_type: 'platform',
        party_id: 0,
        kind: 'adjustment',
        amount_cents: -waived,
        currency: String(addOn.currency ?? 'usd'),
        ...ledgerDescription('bundled_delivery'),
        external_reference: `bundled-delivery:${addOnOrderId}`,
      }).execute()

      // The destination charge shrinks by the waived fee. The application fee
      // carries the courier's share only until Tipami pays the courier from its
      // own balance, so the fee is what shrinks, never the merchant's share.
      const connectPlan = await db.selectFrom('order_connect_payments')
        .where('order_id', '=', addOnOrderId)
        .select(['id', 'total_cents', 'cash_cents', 'courier_cents'])
        .executeTakeFirst()
      if (connectPlan) {
        if (Number(connectPlan.courier_cents) < waived)
          throw new Error('The add-on payment plan carries less for the courier than the waived delivery fee.')
        await db.updateTable('order_connect_payments').set({
          total_cents: nextTotal,
          cash_cents: Number(connectPlan.cash_cents ?? connectPlan.total_cents) - waived,
          courier_cents: Number(connectPlan.courier_cents) - waived,
        }).where('id', '=', Number(connectPlan.id)).execute()
      }
    }

    return { ok: true, waivedDeliveryFeeCents: waived }
  }, sqliteWriteOptions())
}

function point(order: Record<string, unknown>): { latitude: number, longitude: number } | null {
  if (order.delivery_latitude == null || order.delivery_longitude == null)
    return null
  const latitude = Number(order.delivery_latitude)
  const longitude = Number(order.delivery_longitude)
  return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null
}
