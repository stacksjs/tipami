import {
  waitingDeliveryCount,
  availableCourierCount,
  orderForDeliveryEstimate,
  couriersForTravelEstimate,
  busyMarketCouriers,
  activeStopsForRoutes,
  orderForEarlyDispatch,
  couriersForEarlyDispatch,
  pendingCourierOffer,
  lastSequenceForRoute,
} from '../../Queries/Delivery/predictive-dispatch'
import {
  calculatePeakIncentiveCents as commercePeakIncentiveCents,
  predictiveDispatchDelaySeconds as commercePredictiveDispatchDelaySeconds,
} from '@stacksjs/commerce/dispatch'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { distanceInMeters } from '../Business/geo'
import { queueCourierOfferPush } from '../Notify/dispatch'
import { isCourierVehicleType } from '../Courier/vehicle-type'

/**
 * Predictive courier dispatch, route-aware order batching, pre-completion
 * chaining, upfront courier pay summaries, and transparent peak incentives.
 *
 * Uses the exact same pure scheduling/batching/chaining algorithms shipped in
 * `@stacksjs/commerce` (dispatch.ts) so Tipami and any other Stacks marketplace
 * share one consistent dispatch contract.
 */

export interface RichCourierOffer {
  id: number
  orderId: number
  businessName: string
  pickupAddress: string
  dropoffArea: string
  expiresAt: number
  guaranteedPayCents: number
  basePayCents: number
  tipCents: number
  peakIncentiveCents: number
  currency: string
  pickupToDropoffMeters: number
  courierToPickupMeters: number | null
  totalDistanceMeters: number
  estimatedMinutes: number
  priority: boolean
  isBatched: boolean
}

const DEFAULT_OFFER_DURATION_SECONDS = 60
const MAX_BATCH_ORDERS = 2
const MAX_PICKUP_SEPARATION_METERS = 1200
const MAX_DROPOFF_DETOUR_METERS = 2200
const CHAIN_DISTANCE_METERS = 650

export function predictiveDispatchDelaySeconds(prepMinutes: number, courierTravelSeconds: number, bufferSeconds = 120): number {
  return commercePredictiveDispatchDelaySeconds({
    prepMinutes,
    courierTravelSeconds,
    arrivalBufferSeconds: bufferSeconds,
  })
}

export function calculatePeakIncentiveCents(waitingDeliveries: number, availableCouriers: number): number {
  return commercePeakIncentiveCents({ waitingDeliveries, availableCouriers })
}

/** Extract neighborhood/city from a full address without leaking street number before accept. */
export function dropoffNeighborhood(fullAddress: string): string {
  const parts = String(fullAddress ?? '').split(',').map(p => p.trim()).filter(Boolean)
  if (parts.length >= 2)
    return parts.slice(1).join(', ')
  return parts[0] ? parts[0].replace(/^\d+[a-z]?\s+/i, '') : 'Local area'
}

export function estimateOfferTravel(
  pickupToDropoffMeters: number,
  courierToPickupMeters: number | null,
  vehicleType: string | null,
): { totalDistanceMeters: number, estimatedMinutes: number } {
  const totalDistanceMeters = Math.max(0, Math.round(pickupToDropoffMeters)) + Math.max(0, Math.round(courierToPickupMeters ?? 0))
  const metersPerMinute = vehicleType === 'bicycle' ? 233 : 400
  const estimatedMinutes = Math.max(6, Math.round(totalDistanceMeters / metersPerMinute) + 5)
  return { totalDistanceMeters, estimatedMinutes }
}

/**
 * Compute market supply/demand peak incentive (100% paid to courier).
 */
async function marketPeakIncentiveCents(marketId: number): Promise<number> {
  const [waitingRow] = await waitingDeliveryCount(marketId)

  const [courierRow] = await availableCourierCount(marketId)

  return calculatePeakIncentiveCents(Number(waitingRow?.cnt ?? 0), Number(courierRow?.cnt ?? 0))
}

/**
 * Trigger predictive dispatch as soon as the kitchen confirms (`PROCESSING`)
 * a platform delivery order so the courier arrives right when prep completes.
 */
export async function schedulePredictiveDispatch(orderId: number): Promise<{ scheduled: boolean, delaySeconds: number }> {
  const [row] = await orderForDeliveryEstimate(orderId)

  // A bundled add-on rides on its parent's courier and is never dispatched on its own.
  if (!row || row.order_type !== 'DELIVERY' || Number(row.merchant_delivery) === 1 || row.scheduled_for != null || Number(row.rides_with_bundle) === 1)
    return { scheduled: false, delaySeconds: 0 }

  const effectivePrep = Math.max(5, Number(row.prep_time_minutes ?? 15) + Number(row.busy_prep_bump_minutes ?? 0))
  // Estimate nearest courier approach time (default 6 min when no GPS fix yet)
  const couriers = await couriersForTravelEstimate(Number(row.market_id))

  let travelSeconds = 360
  if (row.latitude != null && row.longitude != null && couriers.length > 0) {
    const pickup = { latitude: Number(row.latitude), longitude: Number(row.longitude) }
    const nearest = couriers
      .filter(c => c.latitude != null && c.longitude != null)
      .map(c => ({
        meters: distanceInMeters(pickup, { latitude: Number(c.latitude), longitude: Number(c.longitude) }),
        bike: c.vehicle_type === 'bicycle',
      }))
      .sort((a, b) => a.meters - b.meters)[0]
    if (nearest)
      travelSeconds = Math.max(120, Math.round(nearest.meters / (nearest.bike ? 3.9 : 6.7)))
  }

  const delaySeconds = predictiveDispatchDelaySeconds(effectivePrep, travelSeconds)
  if (delaySeconds <= 0) {
    await offerPredictiveDelivery(orderId)
    return { scheduled: true, delaySeconds: 0 }
  }

  await storeJob('DispatchPredictiveDelivery', {
    queue: 'delivery-offers',
    payload: { orderId },
    delay: delaySeconds,
    maxTries: 3,
    backoff: [5, 15, 30],
  })
  return { scheduled: true, delaySeconds }
}

/** Find a route that can still take a batch or a pre-completion chain. */
async function findBatchOrChainCourier(
  order: Record<string, unknown>,
  business: Record<string, unknown>,
  accepting?: { courierId: number, offerId: number },
): Promise<{ courierId: number, isBatched: boolean, routeId: number, stops: number } | null> {
  const marketId = Number(order.market_id ?? business.market_id)
  const dropoffLat = order.dropoff_pin_latitude ?? order.delivery_latitude
  const dropoffLng = order.dropoff_pin_longitude ?? order.delivery_longitude
  if (business.latitude == null || business.longitude == null || dropoffLat == null || dropoffLng == null)
    return null

  const busyCouriers = await busyMarketCouriers(marketId, accepting?.courierId ?? null, accepting?.offerId ?? null, Number(order.id))

  const candidatePickup = { latitude: Number(business.latitude), longitude: Number(business.longitude) }
  const candidateDropoff = { latitude: Number(dropoffLat), longitude: Number(dropoffLng) }

  if (busyCouriers.length === 0)
    return null

  const courierIds = busyCouriers.map(c => c.id)
  const allRoutes = await db.selectFrom('delivery_routes')
    .where('courier_id', 'in', courierIds)
    .where('status', 'in', ['planned', 'active'])
    .select(['id', 'courier_id', 'stops'])
    .execute() as Array<{ id: number, courier_id: number, stops: number | null }>

  const routesByCourier = new Map<number, Array<{ id: number, stops: number | null }>>()
  for (const r of allRoutes) {
    const list = routesByCourier.get(Number(r.courier_id)) ?? []
    list.push({ id: Number(r.id), stops: r.stops })
    routesByCourier.set(Number(r.courier_id), list)
  }

  const eligibleRouteIds: number[] = []
  for (const courier of busyCouriers) {
    const routes = routesByCourier.get(courier.id) ?? []
    if (routes.length === 1)
      eligibleRouteIds.push(routes[0]!.id)
  }
  if (eligibleRouteIds.length === 0)
    return null

  const allActiveStops = await activeStopsForRoutes(eligibleRouteIds)

  const stopsByRoute = new Map<number, typeof allActiveStops>()
  for (const s of allActiveStops) {
    const rid = Number(s.delivery_route_id)
    const list = stopsByRoute.get(rid) ?? []
    list.push(s)
    stopsByRoute.set(rid, list)
  }

  for (const courier of busyCouriers) {
    const routes = routesByCourier.get(courier.id) ?? []
    const [route] = routes
    if (!route || routes.length > 1)
      continue

    const activeStops = stopsByRoute.get(route.id) ?? []

    if (activeStops.length === 0 || activeStops.some(stop => stop.market_id !== marketId))
      continue

    const match = { courierId: courier.id, routeId: Number(route.id), stops: Number(route.stops ?? 0) }

    // Pre-completion chaining: only one dropoff left and courier is within 650m of finishing it.
    if (activeStops.length === 1 && activeStops[0]!.type === 'dropoff'
      && courier.latitude != null && courier.longitude != null
      && activeStops[0]!.latitude != null && activeStops[0]!.longitude != null) {
      const remaining = distanceInMeters(
        { latitude: courier.latitude, longitude: courier.longitude },
        { latitude: activeStops[0]!.latitude, longitude: activeStops[0]!.longitude },
      )
      if (remaining <= CHAIN_DISTANCE_METERS)
        return { ...match, isBatched: false }
    }

    // Route-aware stacking: never stack priority orders or exceed MAX_BATCH_ORDERS.
    if (order.delivery_speed === 'priority' || activeStops.some(s => s.delivery_speed === 'priority'))
      continue
    const uniqueOrderIds = new Set(activeStops.map(s => s.order_id))
    if (uniqueOrderIds.size >= MAX_BATCH_ORDERS)
      continue

    const activePickup = activeStops.find(s => s.type === 'pickup')
    if (activePickup?.latitude != null && activePickup.longitude != null) {
      const gap = distanceInMeters(candidatePickup, { latitude: activePickup.latitude, longitude: activePickup.longitude })
      if (gap > MAX_PICKUP_SEPARATION_METERS)
        continue
    }

    const activeDropoff = activeStops.filter(s => s.type === 'dropoff').at(-1)
    if (activeDropoff?.latitude != null && activeDropoff.longitude != null) {
      const direct = distanceInMeters(candidatePickup, { latitude: activeDropoff.latitude, longitude: activeDropoff.longitude })
      const chained = distanceInMeters(candidatePickup, candidateDropoff)
        + distanceInMeters(candidateDropoff, { latitude: activeDropoff.latitude, longitude: activeDropoff.longitude })
      if (chained - direct > MAX_DROPOFF_DETOUR_METERS)
        continue
    }

    return { ...match, isBatched: true }
  }

  return null
}

/**
 * Issue a predictive (or batched/chained) delivery offer for a `PROCESSING` or
 * `SHIPPED` order and queue a high-priority push alert to the courier.
 */
export async function offerPredictiveDelivery(orderId: number): Promise<{ offered: boolean, offerId?: number, courierId?: number, isBatched?: boolean }> {
  return await db.transaction(async () => {
    const [order] = await orderForEarlyDispatch(orderId)

    if (!order || order.order_type !== 'DELIVERY' || !['PROCESSING', 'SHIPPED'].includes(String(order.status)) || Number(order.merchant_delivery) === 1
      || Number(order.rides_with_bundle) === 1)
      return { offered: false as const }

    const existingStop = await db.selectFrom('delivery_stops').where('order_id', '=', orderId).select(['id']).executeTakeFirst()
    const existingOffer = await db.selectFrom('delivery_offers').where('order_id', '=', orderId).where('status', '=', 'pending').select(['id']).executeTakeFirst()
    if (existingStop || existingOffer)
      return { offered: false as const }

    const marketId = Number(order.market_id)
    const activeCouriers = await couriersForEarlyDispatch(marketId, orderId)

    let selectedCourierId: number | null = null
    let isBatched = false

    if (activeCouriers.length > 0) {
      if (order.pickup_lat != null && order.pickup_lng != null) {
        const origin = { latitude: Number(order.pickup_lat), longitude: Number(order.pickup_lng) }
        const sorted = activeCouriers
          .filter(c => c.latitude != null && c.longitude != null)
          .map(c => ({ id: c.id, dist: distanceInMeters(origin, { latitude: Number(c.latitude), longitude: Number(c.longitude) }) }))
          .sort((a, b) => a.dist - b.dist)
        selectedCourierId = sorted[0]?.id ?? activeCouriers[0]!.id
      }
      else {
        selectedCourierId = activeCouriers[0]!.id
      }
    }
    else {
      const batchMatch = await findBatchOrChainCourier(order, {
        latitude: order.pickup_lat,
        longitude: order.pickup_lng,
      })
      if (batchMatch) {
        selectedCourierId = batchMatch.courierId
        isBatched = batchMatch.isBatched
      }
    }

    if (selectedCourierId === null)
      return { offered: false as const }

    const peakIncentiveCents = await marketPeakIncentiveCents(marketId)
    const expiresAt = Math.floor(Date.now() / 1000) + DEFAULT_OFFER_DURATION_SECONDS
    const inserted = await db.insertInto('delivery_offers').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      delivery_retry_id: null,
      courier_id: selectedCourierId,
      status: 'pending',
      expires_at: expiresAt,
      peak_incentive_cents: peakIncentiveCents,
      is_batched: isBatched ? 1 : 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    await storeJob('ExpireDeliveryOffer', {
      queue: 'delivery-offers',
      payload: { offerId: inserted.id },
      delay: Math.max(0, expiresAt - Math.floor(Date.now() / 1000)),
      maxTries: 5,
      backoff: [2, 5, 10, 30],
    })
    await queueCourierOfferPush(Number(inserted.id))

    return {
      offered: true as const,
      offerId: Number(inserted.id),
      courierId: selectedCourierId,
      isBatched,
    }
  }, sqliteWriteOptions())
}

/**
 * Return the courier's active pending offer with full upfront pay transparency
 * (guaranteed pay, base, tip, peak bonus, dropoff neighborhood, distance, ETA).
 */
export async function richOfferForCourier(courierId: number): Promise<RichCourierOffer | null> {
  const nowSec = Math.floor(Date.now() / 1000)
  const [row] = await pendingCourierOffer(courierId, nowSec)

  if (!row)
    return null

  const hasPickup = row.pickup_lat != null && row.pickup_lng != null
  const hasDropoff = row.delivery_latitude != null && row.delivery_longitude != null
  const hasCourier = row.courier_lat != null && row.courier_lng != null

  const pickupToDropoffMeters = hasPickup && hasDropoff
    ? Math.round(distanceInMeters(
        { latitude: Number(row.pickup_lat), longitude: Number(row.pickup_lng) },
        { latitude: Number(row.delivery_latitude), longitude: Number(row.delivery_longitude) },
      ))
    : 0
  const courierToPickupMeters = hasPickup && hasCourier
    ? Math.round(distanceInMeters(
        { latitude: Number(row.courier_lat), longitude: Number(row.courier_lng) },
        { latitude: Number(row.pickup_lat), longitude: Number(row.pickup_lng) },
      ))
    : null

  const vehicle = isCourierVehicleType(row.vehicle_type) ? row.vehicle_type : null
  const { totalDistanceMeters, estimatedMinutes } = estimateOfferTravel(pickupToDropoffMeters, courierToPickupMeters, vehicle)
  const basePayCents = Math.max(0, Number(row.delivery_fee ?? 0))
  const tipCents = Math.max(0, Number(row.tip_amount ?? 0))
  const peakIncentiveCents = Math.max(0, Number(row.peak_incentive_cents ?? 0))

  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    businessName: String(row.business_name ?? ''),
    pickupAddress: String(row.pickup_address ?? ''),
    dropoffArea: dropoffNeighborhood(String(row.delivery_address ?? '')),
    expiresAt: Number(row.expires_at),
    guaranteedPayCents: basePayCents + tipCents + peakIncentiveCents,
    basePayCents,
    tipCents,
    peakIncentiveCents,
    currency: String(row.currency ?? 'usd').toLowerCase(),
    pickupToDropoffMeters,
    courierToPickupMeters,
    totalDistanceMeters,
    estimatedMinutes,
    priority: row.delivery_speed === 'priority',
    isBatched: Number(row.is_batched ?? 0) === 1,
  }
}

/**
 * Append a batched order's pickup and dropoff stops onto an existing courier
 * route when the courier accepts a stacked offer while already on delivery.
 */
export async function appendStopsToActiveRoute(
  courierId: number,
  order: Record<string, unknown>,
  business: Record<string, unknown>,
  offer: { id: number, is_batched?: number | null },
): Promise<{ routeId: number } | null> {
  const match = await findBatchOrChainCourier(order, business, { courierId, offerId: offer.id })
  if (!match || match.isBatched !== (Number(offer.is_batched) === 1))
    return null

  const { routeId, stops } = match

  const [seqRow] = await lastSequenceForRoute(routeId)

  const nextSeq = Number(seqRow?.max_seq ?? 0) + 1
  const orderId = Number(order.id)

  await db.insertInto('delivery_stops').values({
    uuid: crypto.randomUUID(),
    delivery_route_id: routeId,
    order_id: orderId,
    sequence: nextSeq,
    status: 'pending',
    type: 'pickup',
    address: `${business.name}, ${business.address}`,
    latitude: business.latitude == null ? null : Number(business.latitude),
    longitude: business.longitude == null ? null : Number(business.longitude),
    recipient_name: String(business.name ?? ''),
    recipient_phone: '',
    notes: '',
  } as never).executeTakeFirst()

  await db.insertInto('delivery_stops').values({
    uuid: crypto.randomUUID(),
    delivery_route_id: routeId,
    order_id: orderId,
    sequence: nextSeq + 1,
    status: 'pending',
    type: 'dropoff',
    address: String(order.delivery_address ?? ''),
    latitude: order.dropoff_pin_latitude != null ? Number(order.dropoff_pin_latitude) : (order.delivery_latitude != null ? Number(order.delivery_latitude) : null),
    longitude: order.dropoff_pin_longitude != null ? Number(order.dropoff_pin_longitude) : (order.delivery_longitude != null ? Number(order.delivery_longitude) : null),
    recipient_name: 'Customer',
    recipient_phone: String(order.contact_phone ?? ''),
    notes: String(order.delivery_instructions ?? ''),
  } as never).executeTakeFirst()

  await db.updateTable('delivery_routes')
    .set({ stops: stops + 2 } as never)
    .where('id', '=', routeId)
    .execute()

  await db.updateTable('ledger_entries')
    .set({ party_id: courierId } as never)
    .where('order_id', '=', orderId)
    .where('party_type', '=', 'courier')
    .where('kind', 'in', ['delivery_fee', 'tip', 'tax_withheld'])
    .execute()

  return { routeId }
}
