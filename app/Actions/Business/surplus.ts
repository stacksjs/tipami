import { db, sql, sqliteWriteOptions } from '@stacksjs/database/runtime'
import {
  activeBagForReservation,
  businessReservationRows,
  buyerReservations,
  pickupReservations,
  previousReservation,
  publicBags,
  recordCollection,
  reservableBags,
  reservedHolds,
  surplusBusiness,
} from '../../Queries/Business/surplus'
import { evaluateConfigurableSurplusBag, getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { normalizePlacementKey } from '../Order/placement-attempt'
import { visualFor } from './identity'
import { t } from '../Locale/translate'
import { ownPhotoPath } from '../Media/own-photo'
import { holdWindowPassed, isPublicSurplusBag, parseRecurringDays, surplusScheduleFor } from './surplus-schedule'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * Surplus Rescue Bags ("Too Good To Go" / Retter-Tüten).
 *
 * Driven by `config/marketplace.ts` (`minDiscountPercent`, `maxQuantityPerReservation`,
 * `defaultPickupStart/End`, feature flags) with recurring daily schedules,
 * idempotent atomic reservations, buyer history, and merchant pickup verification.
 */

export interface SurplusBagView {
  id: number
  uuid: string
  businessId: number
  businessSlug: string
  businessName: string
  city: string
  cuisine: string
  currency: string
  title: string
  description: string
  originalPriceCents: number
  rescuePriceCents: number
  savingsPercent: number
  quantityTotal: number
  quantityRemaining: number
  pickupStart: string
  pickupEnd: string
  dietaryTags: string[]
  isRecurring: boolean
  recurringDays: number[]
  photo: string
  hue: number
  hueEnd: number
}

export interface CreateSurplusBagInput {
  title?: unknown
  description?: unknown
  originalPriceCents?: unknown
  rescuePriceCents?: unknown
  quantityTotal?: unknown
  pickupStart?: unknown
  pickupEnd?: unknown
  dietaryTags?: unknown
  isRecurring?: unknown
  recurringDays?: unknown
  photoUrl?: unknown
}

export interface SurplusReservationView {
  id: number
  uuid: string
  bagId: number
  businessSlug: string
  businessName: string
  title: string
  quantity: number
  totalCents: number
  currency: string
  pickupCode: string
  pickupStart: string
  pickupEnd: string
  pickupDate: string | null
  status: string
  collectedAt: string | null
  redeemedAt: string | null
}

function toReservationView(row: Record<string, unknown>): SurplusReservationView {
  const collected = row.collected_at == null ? (row.redeemed_at == null ? null : String(row.redeemed_at)) : String(row.collected_at)
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    bagId: Number(row.surplus_bag_id),
    businessSlug: String(row.business_slug ?? ''),
    businessName: String(row.business_name ?? ''),
    title: String(row.title ?? ''),
    quantity: Number(row.quantity),
    totalCents: Number(row.total_cents),
    currency: String(row.currency ?? 'usd').toLowerCase(),
    pickupCode: String(row.pickup_code),
    pickupStart: String(row.pickup_start ?? '19:30'),
    pickupEnd: String(row.pickup_end ?? '21:00'),
    pickupDate: row.pickup_date == null ? null : String(row.pickup_date),
    status: String(row.status ?? 'reserved'),
    collectedAt: collected,
    redeemedAt: collected,
  }
}

export async function surplusReservationsForBuyer(visitorToken: unknown, userId: number | null): Promise<SurplusReservationView[]> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)
  if (!customerIds.length)
    return []

  const rows = await buyerReservations(customerIds)
  return rows.map(toReservationView)
}

export type SurplusPickup = Pick<SurplusReservationView,
  'id' | 'title' | 'quantity' | 'totalCents' | 'currency' | 'pickupStart' | 'pickupEnd' | 'pickupDate' | 'collectedAt'>

type PickupFailure = { ok: false, status: 404 | 409 | 422, code: 'pickup_expired' | 'pickup_not_found' | 'pickup_code_conflict' | 'invalid_pickup_code' }
type PickupResult = { ok: true, pickup: SurplusPickup } | PickupFailure
type FoundPickup = { ok: true, reservation: SurplusReservationView } | PickupFailure
type RecordedPickup = { ok: true, reservation: SurplusReservationView, replayed: boolean } | PickupFailure

function pickupSummary(reservation: SurplusReservationView): SurplusPickup {
  const { id, title, quantity, totalCents, currency, pickupStart, pickupEnd, pickupDate, collectedAt } = reservation
  return { id, title, quantity, totalCents, currency, pickupStart, pickupEnd, pickupDate, collectedAt }
}

async function findSurplusPickup(businessSlug: string, input: unknown, reservationId?: number): Promise<FoundPickup> {
  const code = typeof input === 'string' ? input.trim().toUpperCase() : ''
  if (!/^RES-[A-F0-9]{6}$/.test(code))
    return { ok: false, status: 422, code: 'invalid_pickup_code' }

  const rows = await pickupReservations(businessSlug, code, reservationId)
  if (!rows.length)
    return { ok: false, status: 404, code: 'pickup_not_found' }
  if (rows.length > 1)
    return { ok: false, status: 409, code: 'pickup_code_conflict' }

  const row = rows[0]!
  const reservation = toReservationView(row)
  if (reservation.status === 'reserved' && !reservation.collectedAt && holdWindowPassed(row, new Date()))
    return { ok: false, status: 409, code: 'pickup_expired' }
  return { ok: true, reservation }
}

export async function verifySurplusPickup(businessSlug: string, pickupCode: unknown): Promise<PickupResult> {
  const result = await findSurplusPickup(businessSlug, pickupCode)
  return result.ok ? { ok: true, pickup: pickupSummary(result.reservation) } : result
}

async function recordSurplusPickup(
  businessSlug: string,
  pickupCode: unknown,
  staffId: number,
  reservationId?: number,
): Promise<RecordedPickup> {
  return await db.transaction(async () => {
    const result = await findSurplusPickup(businessSlug, pickupCode, reservationId)
    if (!result.ok)
      return result

    const { reservation } = result
    if (reservation.collectedAt || reservation.status !== 'reserved')
      return { ok: true, replayed: true, reservation }

    const collectedAt = new Date().toISOString()
    const changed = await db.updateTable('surplus_reservations')
      .set({ status: 'picked_up', redeemed_at: collectedAt })
      .where('id', '=', reservation.id).where('status', '=', 'reserved')
      .returning('id').executeTakeFirst()
    if (!changed)
      return { ok: false as const, status: 409 as const, code: 'pickup_expired' as const }
    await recordCollection(reservation, collectedAt, staffId)
    return { ok: true, replayed: false, reservation: { ...reservation, status: 'picked_up', collectedAt, redeemedAt: collectedAt } }
  }, sqliteWriteOptions())
}

export async function collectSurplusPickup(
  businessSlug: string,
  reservationId: number,
  pickupCode: unknown,
  staffId: number,
): Promise<PickupResult> {
  if (!Number.isSafeInteger(reservationId) || reservationId < 1)
    return { ok: false, status: 404, code: 'pickup_not_found' }

  const result = await recordSurplusPickup(businessSlug, pickupCode, staffId, reservationId)
  return result.ok ? { ok: true, pickup: pickupSummary(result.reservation) } : result
}

function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(v => String(v).trim().toLowerCase()).filter(Boolean).slice(0, 8)
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return parsed.map(v => String(v).trim().toLowerCase()).filter(Boolean).slice(0, 8)
    }
    catch {}
  }
  return []
}

function toBagView(row: Record<string, unknown>): SurplusBagView {
  const original = Math.max(100, Number(row.original_price_cents ?? 0))
  const rescue = Math.max(50, Number(row.rescue_price_cents ?? 0))
  const savingsPercent = original > rescue
    ? Math.max(1, Math.min(95, Math.round(((original - rescue) / original) * 100)))
    : 0
  const visual = visualFor({
    name: row.business_name,
    slug: row.business_slug,
    type: row.business_type,
    cuisine: row.cuisine,
  })
  const customPhoto = ownPhotoPath(row.photo_url)
  return {
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    businessId: Number(row.business_id),
    businessSlug: String(row.business_slug ?? ''),
    businessName: String(row.business_name ?? ''),
    city: String(row.city ?? ''),
    cuisine: String(row.cuisine ?? ''),
    currency: String(row.currency ?? 'usd').toLowerCase(),
    title: String(row.title ?? ''),
    description: String(row.description ?? ''),
    originalPriceCents: original,
    rescuePriceCents: rescue,
    savingsPercent,
    quantityTotal: Number(row.quantity_total ?? 1),
    quantityRemaining: Number(row.quantity_remaining ?? 0),
    pickupStart: String(row.pickup_start ?? '19:30'),
    pickupEnd: String(row.pickup_end ?? '21:00'),
    dietaryTags: parseTags(row.dietary_tags),
    isRecurring: Number(row.is_recurring ?? 0) === 1,
    recurringDays: parseRecurringDays(row.recurring_days),
    photo: customPhoto || visual.photo,
    hue: visual.hue,
    hueEnd: visual.hueEnd,
  }
}

/** One business ID per reservable bag in this directory batch. */
export async function availableSurplusBusinessIds(businessIds: number[], now: Date, autoExpirePastWindow: boolean): Promise<number[]> {
  if (businessIds.length === 0)
    return []

  const rows = await reservableBags(businessIds)
  return rows.filter(row => isPublicSurplusBag(row, now, autoExpirePastWindow)).map(row => Number(row.business_id))
}

export async function activeSurplusBags(options: {
  market?: string
  businessSlug?: string
  limit?: number
  includeSoldOut?: boolean
} = {}, now = new Date()): Promise<SurplusBagView[]> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return []

  const limit = Math.max(1, Math.min(48, Math.trunc(options.limit ?? 12)))
  const bags: SurplusBagView[] = []
  const pageSize = 48
  for (let offset = 0; bags.length < limit; offset += pageSize) {
    const rows = await publicBags(options, pageSize, offset)

    for (const row of rows) {
      if (!isPublicSurplusBag(row, now, config.surplus.autoExpirePastWindow))
        continue
      bags.push(toBagView(row))
      if (bags.length === limit)
        return bags
    }
    if (rows.length < pageSize)
      break
  }
  return bags
}

export async function createSurplusBag(
  businessSlug: string,
  input: CreateSurplusBagInput,
  now = new Date(),
): Promise<{ ok: true, bag: SurplusBagView } | { ok: false, status: 403 | 404 | 422, reason: string }> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return { ok: false, status: 403, reason: t('refusals.bags_disabled_market') }

  const title = String(input.title ?? '').trim().slice(0, 120)
  const description = String(input.description ?? '').trim().slice(0, 320)
  const pickupStart = String(input.pickupStart ?? config.surplus.defaultPickupStart).trim().slice(0, 20) || config.surplus.defaultPickupStart
  const pickupEnd = String(input.pickupEnd ?? config.surplus.defaultPickupEnd).trim().slice(0, 20) || config.surplus.defaultPickupEnd
  const dietaryTags = parseTags(input.dietaryTags)
  const isRecurring = Boolean(input.isRecurring)
  const recurringDays = parseRecurringDays(input.recurringDays)
  const photoUrl = ownPhotoPath(input.photoUrl)
  if (String(input.photoUrl ?? '').trim() && !photoUrl)
    return { ok: false, status: 422, reason: t('replies.photo_upload_only') }

  if (title.length < 3)
    return { ok: false, status: 422, reason: t('refusals.bag_title_short') }

  const validated = evaluateConfigurableSurplusBag({
    originalPriceCents: Number(input.originalPriceCents ?? 0),
    rescuePriceCents: Number(input.rescuePriceCents ?? 0),
    quantityTotal: Number(input.quantityTotal ?? 3),
    pickupStart,
    pickupEnd,
  }, config)

  if (!validated.ok)
    return { ok: false, status: 422, reason: validated.reason }

  const [business] = await surplusBusiness(businessSlug)
  if (!business)
    return { ok: false, status: 404, reason: t('refusals.business_not_found') }

  if (!parseBusinessFeatures(business.features_json).rescueBagsEnabled)
    return { ok: false, status: 403, reason: t('refusals.bag_feature_off') }

  const { date, runsToday, beforeClose } = surplusScheduleFor({
    timezone: business.timezone, pickup_end: pickupEnd, recurring_days: recurringDays,
  }, now, config.surplus.autoExpirePastWindow)
  if (!isRecurring && config.surplus.autoExpirePastWindow && !beforeClose)
    return { ok: false, status: 422, reason: t('refusals.bag_window_past') }

  const active = !isRecurring || (runsToday && beforeClose)
  const uuid = crypto.randomUUID()
  const timestamp = now.toISOString()
  const inserted = await db.insertInto('surplus_bags').values({
    uuid,
    business_id: Number(business.id),
    title,
    description,
    original_price_cents: validated.originalPriceCents,
    rescue_price_cents: validated.rescuePriceCents,
    quantity_total: validated.quantityTotal,
    quantity_remaining: active ? validated.quantityTotal : 0,
    pickup_start: pickupStart,
    pickup_end: pickupEnd,
    dietary_tags: JSON.stringify(dietaryTags),
    is_active: active ? 1 : 0,
    is_recurring: isRecurring ? 1 : 0,
    recurring_days: JSON.stringify(recurringDays),
    photo_url: photoUrl,
    published_on: active ? date : null,
    created_at: timestamp,
    updated_at: timestamp,
  }).returningAll().executeTakeFirstOrThrow()
  const bag = toBagView({
    ...inserted,
    business_slug: business.slug,
    business_name: business.name,
    business_type: business.type,
    city: business.city,
    cuisine: business.cuisine,
    currency: business.currency,
  })
  return { ok: true, bag }
}

async function nextSurplusPickupCode(businessId: number): Promise<string> {
  while (true) {
    const code = `RES-${crypto.randomUUID().slice(0, 6).toUpperCase()}`
    const existing = await db.selectFrom('surplus_reservations')
      .innerJoin('surplus_bags', 'surplus_bags.id', '=', 'surplus_reservations.surplus_bag_id')
      .select('surplus_reservations.id')
      .where('surplus_bags.business_id', '=', businessId)
      .where('surplus_reservations.pickup_code', '=', code)
      .executeTakeFirst()
    if (!existing)
      return code
  }
}

export async function reserveSurplusBag(
  bagId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  quantityInput = 1,
  idempotencyKey?: unknown,
  now = new Date(),
): Promise<{ ok: true, replayed: boolean, reservation: SurplusReservationView, quantityRemaining: number } | { ok: false, status: 403 | 404 | 409 | 422, reason: string, code?: 'too_many_holds' | 'sold_out' | 'low_stock', quantityRemaining?: number }> {
  const config = await getMarketplaceConfig()
  if (!Number.isSafeInteger(bagId) || bagId < 1)
    return { ok: false, status: 422, reason: t('refusals.bag_invalid') }

  const maxQty = Math.max(1, config.surplus.maxQuantityPerReservation)
  const quantity = Math.max(1, Math.min(maxQty, Math.round(Number(quantityInput) || 1)))
  const attemptKey = idempotencyKey === undefined ? null : normalizePlacementKey(idempotencyKey)
  if (idempotencyKey !== undefined && !attemptKey)
    return { ok: false, status: 422, reason: t('refusals.bag_attempt_invalid') }

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, 'Local Rescuer')
  if (!customerId)
    return { ok: false, status: 403, reason: t('refusals.bag_sign_in') }

  return await db.transaction(async () => {
    if (attemptKey) {
      const [previous] = await previousReservation(attemptKey)
      if (previous) {
        const buyerCustomerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
        if (!buyerCustomerIds.includes(Number(previous.customer_id))
          || Number(previous.surplus_bag_id) !== bagId
          || Number(previous.quantity) !== quantity)
          return { ok: false as const, status: 409 as const, reason: t('refusals.bag_attempt_used') }

        return {
          ok: true as const,
          replayed: true,
          quantityRemaining: Number(previous.quantity_remaining),
          reservation: toReservationView(previous),
        }
      }
    }

    if (!config.features.rescueBags)
      return { ok: false as const, status: 403 as const, reason: t('refusals.bags_disabled') }

    // A hold is free, so one buyer may keep only a few at once: otherwise one
    // person could take a whole evening's bags without meaning to collect them.
    const holderIds = [...new Set([customerId, ...await customerIdsForBuyer(buyer.visitorToken, buyer.userId)])]
    const heldNow = (await liveHolds(holderIds, now)).length
    const maxHolds = Math.max(1, config.surplus.maxActiveHoldsPerBuyer)
    if (heldNow >= maxHolds)
      return { ok: false as const, status: 409 as const, reason: t('tipami_features.rescue_too_many_holds', { count: heldNow }), code: 'too_many_holds' as const }

    const [bag] = await activeBagForReservation(bagId)
    if (!bag)
      return { ok: false as const, status: 404 as const, reason: t('refusals.bag_not_found') }
    if (Number(bag.is_partner ?? 0) !== 1)
      return { ok: false as const, status: 403 as const, reason: t('refusals.bag_partners_only') }
    if (Number(bag.orders_paused ?? 0) === 1)
      return { ok: false as const, status: 409 as const, reason: t('refusals.market_paused') }
    if (!parseBusinessFeatures(bag.features_json).rescueBagsEnabled)
      return { ok: false as const, status: 403 as const, reason: t('refusals.bags_paused') }

    const pickup = surplusScheduleFor(bag, now, config.surplus.autoExpirePastWindow)
    if (!pickup.availableForPickup)
      return { ok: false as const, status: 409 as const, reason: t('refusals.bag_not_today') }

    const remaining = Number(bag.quantity_remaining ?? 0)
    if (remaining < quantity) {
      return {
        ok: false as const,
        status: 409 as const,
        code: remaining <= 0 ? 'sold_out' as const : 'low_stock' as const,
        quantityRemaining: Math.max(0, remaining),
        reason: remaining <= 0
          ? t('purchase_history.sold_out')
          : remaining === 1 ? t('purchase_history.last_bag') : t('purchase_history.low_stock', { count: remaining }),
      }
    }

    const nextRemaining = remaining - quantity
    await db.updateTable('surplus_bags')
      .set({ quantity_remaining: nextRemaining, updated_at: sql`CURRENT_TIMESTAMP` })
      .where('id', '=', bagId).execute()

    const uuid = attemptKey ?? crypto.randomUUID()
    const pickupCode = await nextSurplusPickupCode(Number(bag.business_id))
    const totalCents = Number(bag.rescue_price_cents) * quantity

    const inserted = await db.insertInto('surplus_reservations').values({
      uuid,
      surplus_bag_id: bagId,
      customer_id: customerId,
      quantity,
      total_cents: totalCents,
      pickup_code: pickupCode,
      status: 'reserved',
    }).returning(['id', 'uuid', 'surplus_bag_id', 'quantity', 'total_cents', 'pickup_code', 'status']).executeTakeFirst()

    if (!inserted)
      throw new Error('Rescue bag reservation could not be saved.')

    const reservation = toReservationView({ ...bag, ...inserted, pickup_date: pickup.date })
    await db.insertInto('surplus_reservation_details').values({
      reservation_id: reservation.id,
      currency: reservation.currency,
      pickup_start: reservation.pickupStart,
      pickup_end: reservation.pickupEnd,
      pickup_date: reservation.pickupDate,
    }).execute()

    return {
      ok: true as const,
      replayed: false,
      quantityRemaining: nextRemaining,
      reservation,
    }
  }, sqliteWriteOptions())
}

/** Holds these customer rows have made that still keep a bag: reserved, and their pickup window not over. */
async function liveHolds(customerIds: number[], now: Date): Promise<number[]> {
  if (customerIds.length === 0)
    return []
  const rows = await reservedHolds(customerIds)
  return rows.filter(row => !holdWindowPassed(row, now)).map(row => Number(row.id))
}

export async function businessSurplusReservations(businessSlug: string, limit = 30): Promise<SurplusReservationView[]> {
  const rows = await businessReservationRows(businessSlug, Math.max(1, Math.min(100, limit)))
  return rows.map(toReservationView)
}

/**
 * Merchant verifies a customer's Rescue Bag QR / pickup code and marks it picked up.
 */
export async function redeemSurplusReservation(
  businessSlug: string,
  pickupCode: unknown,
  staffId: number,
): Promise<{ ok: true, reservation: SurplusReservationView } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const result = await recordSurplusPickup(businessSlug, pickupCode, staffId)
  if (!result.ok) {
    const messages = {
      invalid_pickup_code: t('tipami_features.rescue_invalid_code'),
      pickup_not_found: t('tipami_features.rescue_pickup_not_found'),
      pickup_code_conflict: t('tipami_features.rescue_code_conflict'),
      pickup_expired: t('purchase_history.pickup_expired'),
    }
    return { ok: false, status: result.status, reason: messages[result.code] }
  }
  if (result.replayed)
    return { ok: false, status: 409, reason: t('refusals.bag_picked_up') }
  return { ok: true, reservation: result.reservation }
}
