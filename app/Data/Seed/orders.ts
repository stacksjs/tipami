import { shippings } from '@stacksjs/commerce'
import { db } from '@stacksjs/database'
import { addDays, todayIn, zonedTimeToUtc } from '@stacksjs/datetime'
import historyBike from '../../../database/data/demo-history-bike.json'
import historyCar from '../../../database/data/demo-history-car.json'
import { demoBuyers, demoHistoryBusinesses } from '../../../database/data/demo-history'
import { distanceInMeters } from '../../Actions/Business/geo'
import { recordBatch } from '../../Actions/Courier/pings'
import { isCourierVehicleType } from '../../Actions/Courier/vehicle-type'
import { dispatchOrder } from '../../Actions/Delivery/dispatch'
import { advanceOrder } from '../../Actions/Merchant/board'
import { immediateOrderState, kitchenPrepMinutes, orderSchedule } from '../../Actions/Order/order-times'
import { placeDemoOrder } from '../../Actions/Order/place'
import { customerForBuyer } from '../../Actions/Visitor/identity'
import { DEMO_COURIER_LICENSE, DEMO_COURIER_PHONE, LA_COURIERS } from './couriers'
import { seededRandom } from './random'

const historicalOrders = 576
const recentOrders = 24
const minute = 60_000
const historyByVehicle = { bicycle: historyBike, motor_vehicle: historyCar }

/**
 * Order history, placed rather than fabricated.
 *
 * Demo orders use the same placement logic as checkout, so the prices,
 * modifier rules, fee split and ledger rows
 * are produced by the code that will be blamed if they are wrong. Writing rows
 * into `orders` directly would be faster and would demonstrate nothing: a
 * seeded ledger that the real path could never produce is worse than no ledger,
 * because it looks like evidence.
 *
 * The result is a kitchen with tickets on it, couriers carrying something, and
 * statements with figures in them, on any fresh database.
 */
export async function seedOrders(): Promise<{ orders: number, dispatched: number, completed: number }> {
  const existing = await db.selectFrom('orders').select(['id']).executeTakeFirst() as { id: number } | undefined

  // Idempotent like the rest of the seeder: a deploy re-runs this, and doubling
  // the history every time would make the money screens quietly wrong.
  if (existing)
    return { orders: 0, dispatched: 0, completed: 0 }

  const customers = []
  for (const buyer of demoBuyers) {
    const visitorToken = crypto.randomUUID().replace(/-/g, '')
    const customerId = await customerForBuyer(visitorToken, null, buyer.name)
    const address = await db.insertInto('addresses').values({
      uuid: crypto.randomUUID(),
      customer_id: customerId,
      label: 'Home',
      line: buyer.line,
      city: buyer.city,
      postal_code: buyer.postalCode,
      latitude: buyer.latitude,
      longitude: buyer.longitude,
      verified_market: 'los-angeles',
      is_default: 1,
    } as never).returning('id').executeTakeFirstOrThrow()
    customers.push({ name: buyer.name, visitorToken, addressId: Number(address.id) })
  }

  // Deterministic, so a screenshot keeps matching the database.
  const next = seededRandom(20260829)

  const couriers = []
  for (const fixture of LA_COURIERS) {
    const courier = await db.selectFrom('couriers').where('name', '=', fixture.name)
      .where('license', '=', DEMO_COURIER_LICENSE).where('phone', '=', DEMO_COURIER_PHONE)
      .where('vehicle_number', '=', fixture.vehicle).where('status', '=', 'active')
      .select(['id', 'vehicle_type']).executeTakeFirstOrThrow()
    if (!isCourierVehicleType(courier.vehicle_type))
      throw new Error(`The demo courier ${fixture.name} needs a known vehicle type.`)
    couriers.push({ id: Number(courier.id), vehicleType: courier.vehicle_type })
  }

  const productsByBusiness = new Map<string, number[]>()
  const hoursByBusiness = new Map<string, Awaited<ReturnType<typeof orderSchedule>>>()
  const timeZone = 'America/Los_Angeles'
  for (const slug of demoHistoryBusinesses) {
    const business = await db.selectFrom('businesses').where('slug', '=', slug)
      .select(['id', 'prep_time_minutes', 'busy_prep_bump_minutes']).executeTakeFirstOrThrow()
    const products = await db.selectFrom('products').where('business_id', '=', Number(business.id))
      .where('is_available', '=', 1).orderBy('id', 'asc').select('id').execute()
    productsByBusiness.set(slug, products.map(row => Number(row.id)))
    hoursByBusiness.set(slug, await orderSchedule(Number(business.id), timeZone, kitchenPrepMinutes(business)))
  }

  let dispatched = 0
  let completedDeliveries = 0
  const count = historicalOrders + recentOrders
  const started = new Date()
  const localDay = todayIn(timeZone, started)

  for (let index = 0; index < count; index++) {
    const historical = index < historicalOrders
    const activity = historical ? index : index - historicalOrders
    const slug = demoHistoryBusinesses[activity % demoHistoryBusinesses.length]!
    const productIds = productsByBusiness.get(slug)!
    if (!productIds.length)
      throw new Error(`Missing seed products for ${slug}.`)

    const fulfilment = activity % 3 === 2 ? 'pickup' : 'delivery'
    const courier = couriers[completedDeliveries % couriers.length]!
    const road = historical && fulfilment === 'delivery'
      ? historyByVehicle[courier.vehicleType].routes.find(route => route.slug === slug)
      : undefined
    if (historical && fulfilment === 'delivery' && !road)
      throw new Error(`Missing ${courier.vehicleType} demo road for ${slug}.`)

    const customer = customers[road?.buyer ?? activity % customers.length]!
    const lines = []
    const lineCount = 1 + next(3)
    for (let line = 0; line < lineCount; line++) {
      const productId = productIds[next(productIds.length)]!
      lines.push({ productId, quantity: 1 + next(2), modifierIds: await requiredChoices(productId, next) })
    }

    let target = started.valueOf() - (recentOrders - activity) * minute
    if (historical) {
      const historyDay = addDays(localDay, -Math.ceil((historicalOrders - index) / 16))
      target = zonedTimeToUtc(`${historyDay}T11:00`, timeZone).valueOf() + (index % 16) * 30 * minute
    }
    const placedAt = serviceTime(hoursByBusiness.get(slug)!, target)

    const placed = await placeDemoOrder({
      businessSlug: slug,
      lines,
      fulfilment,
      customerName: customer.name,
      visitorToken: customer.visitorToken,
      deliveryAddressId: fulfilment === 'delivery' ? customer.addressId : undefined,
      tipCents: fulfilment === 'delivery' ? [0, 200, 300, 500][next(4)] : 0,
    }, placedAt)
    if (!placed.ok)
      throw new Error(`Could not place demo order at ${slug}: ${placed.reason}`)

    const orderId = placed.orderId
    const createdAt = placedAt.toISOString()
    await db.updateTable('orders').set({ created_at: createdAt, updated_at: createdAt }).where('id', '=', orderId).execute()
    await db.updateTable('ledger_entries').set({ created_at: createdAt }).where('order_id', '=', orderId).execute()
    await db.updateTable('order_items').set({ created_at: createdAt }).where('order_id', '=', orderId).execute()

    if (!historical && activity >= 21)
      continue
    await advanceDemoOrder(orderId, 'PROCESSING')
    if (!historical && activity >= 18)
      continue
    await advanceDemoOrder(orderId, 'SHIPPED')

    if (historical) {
      const readyAt = placedAt.valueOf() + 15 * minute
      const completedAt = road
        ? await completeDemoDelivery(orderId, courier.id, road, readyAt)
        : readyAt + 5 * minute

      if (road)
        completedDeliveries++
      else
        await advanceDemoOrder(orderId, 'DELIVERED')

      // It arrived when the fixture says it did, not the minute the seeder ran.
      const arrivedAt = new Date(completedAt).toISOString()
      await db.updateTable('orders').set({ updated_at: arrivedAt, delivered_at: arrivedAt } as never)
        .where('id', '=', orderId).execute()
    }
    else if (fulfilment === 'delivery' && (await dispatchOrder(orderId)).ok) {
      dispatched++
    }
  }

  return { orders: count, dispatched, completed: historicalOrders }
}

/** Completed and in-flight fixtures must have been placed during service. */
function serviceTime(schedule: Awaited<ReturnType<typeof orderSchedule>>, target: number): Date {
  for (let offset = 0; offset <= 7 * 1440; offset++) {
    const time = new Date(target - offset * minute)
    if (immediateOrderState(schedule, time) !== 'closed')
      return time
  }
  throw new Error('The demo kitchen has no time to prepare an order in the last seven days.')
}

async function advanceDemoOrder(orderId: number, status: string): Promise<void> {
  const result = await advanceOrder(orderId, status)
  if (!result.ok)
    throw new Error(`Order ${orderId} could not move to ${status}: ${result.reason}`)
}

async function completeDemoDelivery(orderId: number, courierId: number, road: typeof historyCar.routes[number], readyAt: number): Promise<number> {
  const run = await dispatchOrder(orderId, courierId)
  if (!run.ok || !run.routeId)
    throw new Error(`Could not dispatch demo order ${orderId}: ${run.reason}`)

  await shippings.tracking.startRoute(run.routeId)
  const stops = await db.selectFrom('delivery_stops').where('delivery_route_id', '=', run.routeId)
    .orderBy('sequence', 'asc').select(['id', 'type']).execute()
  if (stops.length !== 2 || stops[0]?.type !== 'pickup' || stops[1]?.type !== 'dropoff')
    throw new Error(`Demo order ${orderId} did not receive a pickup and a drop-off.`)

  for (const stop of stops) {
    if (!await shippings.tracking.startStop(Number(stop.id)) || !await shippings.tracking.completeStop(Number(stop.id)))
      throw new Error(`Could not complete a stop for demo order ${orderId}.`)
  }

  const startedAt = new Date(readyAt).toISOString()
  const pickupAt = readyAt + 2 * minute
  const arrivalAt = pickupAt + road.durationSeconds * 1000
  const completedAt = arrivalAt + minute
  const finishedAt = new Date(completedAt).toISOString()
  await db.updateTable('delivery_routes').set({
    created_at: startedAt, started_at: startedAt, completed_at: finishedAt,
    delivery_time: Math.ceil((completedAt - readyAt) / minute),
    total_distance: Math.round(road.distanceMeters / 1609.344),
    last_active: completedAt,
  }).where('id', '=', run.routeId).execute()
  await db.updateTable('delivery_stops').set({ created_at: startedAt, arrived_at: startedAt, completed_at: new Date(pickupAt).toISOString() })
    .where('id', '=', stops[0].id).execute()
  await db.updateTable('delivery_stops').set({ created_at: startedAt, arrived_at: new Date(arrivalAt).toISOString(), completed_at: finishedAt })
    .where('id', '=', stops[1].id).execute()

  let travelled = 0
  const points = road.points.map(([latitude, longitude]) => ({ latitude: latitude!, longitude: longitude! }))
  const distances = points.map((point, index) => {
    if (index)
      travelled += distanceInMeters(points[index - 1]!, point)
    return travelled
  })
  if (!travelled)
    throw new Error(`Demo order ${orderId} has a road with no length.`)
  const pings = points.map((point, index) => ({
    ...point,
    accuracy: 10,
    recordedAt: pickupAt + Math.round((distances[index]! / travelled) * road.durationSeconds * 1000),
  }))
  const result = await recordBatch(courierId, pings)
  if (result.rejected)
    throw new Error(`The courier history for demo order ${orderId} failed validation.`)
  return completedAt
}

/**
 * Answer the questions a product insists on being asked.
 *
 * A group with `min_selections` of one is a question the kitchen needs answered
 * before it can cook: which size, how the eggs. `placeOrder` rejects an order
 * that skips one, correctly, which meant a seeder passing no modifiers quietly
 * dropped three quarters of its history on the floor and reported success.
 *
 * Picking the marked default keeps the seeded orders looking like orders a
 * person placed rather than every line taking the most expensive upgrade.
 */
async function requiredChoices(productId: number, next: (bound: number) => number): Promise<number[]> {
  const groups = await db.selectFrom('modifier_groups')
    .where('product_id', '=', productId)
    .where('min_selections', '>=', 1)
    .orderBy('position', 'asc')
    .select(['id', 'min_selections'])
    .execute() as Array<{ id: number, min_selections: number }>

  const chosen: number[] = []

  for (const group of groups) {
    const options = await db.selectFrom('modifiers')
      .where('modifier_group_id', '=', Number(group.id))
      .orderBy('position', 'asc')
      .select(['id', 'is_default'])
      .execute() as Array<{ id: number, is_default: number }>

    if (options.length === 0)
      continue

    // Mostly the default, occasionally something else, so the tickets on the
    // kitchen board are not twenty identical lines.
    const preferred = options.find(option => Number(option.is_default) === 1) ?? options[0]
    const pick = next(4) === 0 ? options[next(options.length)] ?? preferred : preferred

    for (let taken = 0; taken < Math.max(1, Number(group.min_selections)); taken++) {
      const option = taken === 0 ? pick : options[taken]

      if (option && !chosen.includes(Number(option.id)))
        chosen.push(Number(option.id))
    }
  }

  return chosen
}
