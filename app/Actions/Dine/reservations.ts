import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import {
  formatReservationTime,
  formatStoreNextAvailable,
  validateReservationRequest,
} from '../../Shared/commerce-extensions'
import type { ReservationSlot } from '../../Shared/commerce-extensions'
import { addDays, isReservableDate, MAX_RESERVATION_DAYS_AHEAD, reservationSlotsForDay, seatsFreeFor } from '../../Shared/reservation-days'
import { currentLocale, t, translateFor } from '../Locale/translate'
import { notifyRestaurantReservation } from '../Notify/dispatch'
import type { DiningMetadata } from './dining-metadata'
import { resolveDiningMetadata } from './dining-metadata'
import { loadHours, marketTimezone } from '../Business/business-hours'
import { distanceInMeters, formatDistance } from '../Business/geo'
import { localTime, openStatus } from '../Business/hours'
import { visualFor } from '../Business/identity'
import { hidesAddress, publicAddress, publicCoordinates } from '../Business/privacy'
import type { Region } from '../Business/regions'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * Dine-out table reservations, structured dining metadata, and "Most booked"
 * discovery powered by live restaurant hours and persisted bookings.
 */

export interface ReservationOfferView {
  /** Whether a table can be booked here: a partner, so somebody sees the booking. */
  enabled: boolean
}

export interface AllergyPolicyView {
  acceptsInAppRequests: boolean
  notice: string
}

export interface BusinessDiningProfile {
  dining: DiningMetadata
  reservationOffer: ReservationOfferView
  allergyPolicy: AllergyPolicyView
  photoRewardCents: number
}

export interface TableReservationView {
  id: number
  uuid: string
  businessId: number
  businessSlug: string
  businessName: string
  guestName: string
  guestPhone: string
  partySize: number
  reservedDate: string
  timeSlot: string
  timeLabel: string
  /** The restaurant's zone, whose day and clock the booking is on. Only on a guest's own list. */
  timeZone?: string
  status: string
  confirmationCode: string
  notes: string
  createdAt: string | null
}

export interface MostBookedPlaceView {
  id: number
  slug: string
  name: string
  cuisine: string
  type: string
  city: string
  address: string
  priceTier: number
  ratingAverage: number
  ratingCount: number
  latitude: number
  longitude: number
  distanceMeters: number
  distanceLabel: string
  photo: string
  photoSrcset: string
  photoBlur: string
  hue: number
  hueEnd: number
  icon: string
  bookingCount: number
  currency: string
}

export interface HydratedCartStore {
  slug: string
  name: string
  photo: string
  photoBlur: string
  hue: number
  hueEnd: number
  icon: string
  currency: string
  openState: 'open' | 'closed' | 'unknown'
  statusNote: string
  offersDelivery: boolean
  offersPickup: boolean
}

function parseDiningDetailsJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim())
    return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  }
  catch {
    return {}
  }
}

/** `reservationOffer.enabled` below, over a joined `businesses` row `b`. */
const takesReservationsSql = `(b.is_partner = 1 AND COALESCE(
  CASE WHEN json_valid(b.dining_details_json) THEN json_extract(b.dining_details_json, '$.acceptsReservations') END,
  COALESCE(b.offers_dine_in, 0) = 1 OR COALESCE(b.type, 'restaurant') IN ('restaurant', 'bar')
))`

/** Build the structured dining details, reservation offer, and allergy policy for any business. */
export function diningProfileFor(business: Record<string, unknown>, currency = 'usd', locale = currentLocale()): BusinessDiningProfile {
  const details = parseDiningDetailsJson(business.dining_details_json)
  const offersDineIn = Number(business.offers_dine_in ?? 0) === 1
  const isPartner = Number(business.is_partner ?? 0) === 1
  const type = String(business.type ?? 'restaurant')
  // A directory listing nobody runs has nobody to read a booking, so only a
  // partner takes them, whatever its type.
  const acceptsReservations = isPartner && (details.acceptsReservations !== undefined
    ? Boolean(details.acceptsReservations)
    : (offersDineIn || type === 'restaurant' || type === 'bar'))

  const dining = resolveDiningMetadata({
    priceTier: Number(business.price_tier ?? 2),
    currency,
    priceRangeLabel: typeof details.priceRange === 'string' ? details.priceRange : null,
    paymentOptions: Array.isArray(details.paymentOptions) ? details.paymentOptions.map(String) : null,
    cuisine: typeof business.cuisine === 'string' && business.cuisine.trim() ? business.cuisine : null,
    dressCode: typeof details.dressCode === 'string' ? details.dressCode : null,
    diningStyle: typeof details.diningStyle === 'string' ? details.diningStyle : null,
    parking: typeof details.parking === 'string' ? details.parking : null,
    phone: typeof business.phone === 'string' && !hidesAddress(business.type) ? business.phone : null,
  }, locale)

  const acceptsInAppAllergy = details.acceptsInAppAllergyRequests === true
  const allergyNotice = typeof details.allergyNotice === 'string' && details.allergyNotice.trim()
    ? details.allergyNotice.trim()
    : (acceptsInAppAllergy
        ? translateFor('dish_drawer.allergy_notes', locale)
        : translateFor('dish_drawer.allergy_default_notice', locale))

  const photoRewardCents = details.photoRewardCents !== undefined
    ? Math.max(0, Number(details.photoRewardCents) || 0)
    : (isPartner ? 300 : 0)

  return {
    dining,
    reservationOffer: {
      enabled: acceptsReservations,
    },
    allergyPolicy: {
      acceptsInAppRequests: acceptsInAppAllergy,
      notice: allergyNotice,
    },
    photoRewardCents,
  }
}

export function todayIsoInZone(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const y = parts.find(p => p.type === 'year')?.value ?? '2026'
  const m = parts.find(p => p.type === 'month')?.value ?? '01'
  const d = parts.find(p => p.type === 'day')?.value ?? '01'
  return `${y}-${m}-${d}`
}

function confirmationCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  return `TP-${Array.from(bytes, b => alphabet[b % alphabet.length]).join('')}`
}

export function shapeReservation(row: Record<string, unknown>, businessSlug: string, businessName: string): TableReservationView {
  const slot = String(row.time_slot ?? '18:00')
  const parts = slot.split(':').map(Number)
  const h = parts[0] ?? 18
  const m = parts[1] ?? 0
  const minute = (Number.isFinite(h) ? h : 18) * 60 + (Number.isFinite(m) ? m : 0)
  return {
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    businessId: Number(row.business_id),
    businessSlug,
    businessName,
    guestName: String(row.guest_name ?? 'Guest'),
    guestPhone: String(row.guest_phone ?? ''),
    partySize: Number(row.party_size ?? 2),
    reservedDate: String(row.reserved_date ?? ''),
    timeSlot: slot,
    timeLabel: formatReservationTime(minute, currentLocale() !== 'en').label,
    status: String(row.status ?? 'confirmed'),
    confirmationCode: String(row.confirmation_code ?? ''),
    notes: String(row.notes ?? ''),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

function minuteOfTime(time: string): number {
  const [hour, minute] = time.split(':').map(Number)
  return (hour ?? 0) * 60 + (minute ?? 0)
}

/** What is still free at a restaurant's tables on one day, by the minute a party would sit down. */
async function seatsFreeOn(businessId: number, date: string): Promise<(minute: number) => number> {
  const [tables, booked] = await Promise.all([
    db.selectFrom('tables').where('business_id', '=', businessId).select(['seats', 'is_active']).execute() as unknown as Promise<Array<{ seats: number | null, is_active: unknown }>>,
    db.selectFrom('table_reservations')
      .where('business_id', '=', businessId)
      .where('reserved_date', '=', date)
      .where('status', 'in', ['confirmed', 'seated'])
      .select(['time_slot', 'party_size'])
      .execute() as unknown as Promise<Array<{ time_slot: string, party_size: number | null }>>,
  ])
  const seats = tables.length === 0 ? null : tables.filter(table => Number(table.is_active) === 1).map(table => Number(table.seats ?? 2))
  const sittings = booked.map(row => ({ startMinute: minuteOfTime(String(row.time_slot)), partySize: Math.max(1, Number(row.party_size ?? 2)) }))
  return minute => seatsFreeFor(seats, sittings, minute)
}

export async function reservationSlotsFor(
  slug: string,
  options: { date?: string, day?: number, partySize?: number, now?: Date } = {},
): Promise<{
  businessSlug: string
  businessName: string
  currency: string
  today: string
  date: string
  partySize: number
  profile: BusinessDiningProfile
  slots: ReservationSlot[]
} | null> {
  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .select([
      'businesses.id',
      'businesses.slug',
      'businesses.name',
      'businesses.type',
      'businesses.cuisine',
      'businesses.price_tier',
      'businesses.phone',
      'businesses.is_partner',
      'businesses.offers_dine_in',
      'businesses.dining_details_json',
      'markets.currency',
      'markets.timezone',
    ] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const tz = marketTimezone(business.timezone)
  const now = options.now ?? new Date()
  const today = todayIsoInZone(tz, now)
  // A caller names a date, or how many days from today, where "today" is the
  // restaurant's: a phone's own clock can already be on tomorrow.
  const date = options.date ?? addDays(today, Math.max(0, Math.min(MAX_RESERVATION_DAYS_AHEAD, Math.round(Number(options.day) || 0))))
  const bookable = isReservableDate(date, today)
  const partySize = Math.max(1, Math.min(20, Math.round(Number(options.partySize) || 2)))
  const currency = String(business.currency ?? 'usd')
  const profile = diningProfileFor(business, currency)

  const [hoursMap, seatsFreeAt] = await Promise.all([
    loadHours([Number(business.id)]),
    seatsFreeOn(Number(business.id), date),
  ])

  const clock = localTime(now, tz)
  const nowMinute = date === today ? clock.minuteOfDay : null

  const slots = profile.reservationOffer.enabled && bookable
    ? reservationSlotsForDay(hoursMap.get(Number(business.id)) ?? [], date, {
        partySize,
        nowMinute,
        seatsFreeAt,
        use24Hour: currentLocale() !== 'en',
      })
    : []

  return {
    businessSlug: String(business.slug),
    businessName: String(business.name),
    currency,
    today,
    date,
    partySize,
    profile,
    slots,
  }
}

export async function createTableReservation(
  slug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: { guestName: string, partySize: number, date: string, time: string, guestPhone?: string, notes?: string },
): Promise<{ ok: true, reservation: TableReservationView } | { ok: false, status: 404 | 409 | 422, reason: string, code?: 'reservation_already_that_day' | 'reservation_too_many' }> {
  const valid = validateReservationRequest(input)
  if (!valid.ok)
    return { ok: false, status: 422, reason: t(`dine_out.reservation_invalid_${valid.field}`) }

  const availability = await reservationSlotsFor(slug, { date: valid.date, partySize: valid.partySize })
  if (!availability)
    return { ok: false, status: 404, reason: t('replies.business_not_found') }
  if (!availability.profile.reservationOffer.enabled)
    return { ok: false, status: 409, reason: t('dine_out.reservations_off', { name: availability.businessName }) }

  const chosenSlot = availability.slots.find(s => s.time === valid.time)
  if (!chosenSlot)
    return { ok: false, status: 422, reason: t('dine_out.reservation_time_gone') }
  if (chosenSlot.seatsAvailable < valid.partySize)
    return { ok: false, status: 409, reason: t('dine_out.reservation_time_full') }

  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'name'])
    .executeTakeFirst() as { id: number, slug: string, name: string } | undefined
  if (!business)
    return { ok: false, status: 404, reason: t('replies.business_not_found') }

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, valid.guestName)
  const uuid = crypto.randomUUID()
  const code = confirmationCode()

  const result = await db.transaction(async () => {
    // A booking holds seats a restaurant turns other guests away for, and it
    // costs nothing to make: one table per place per day, and a few at a time.
    const mine = customerId === null ? [] : [...new Set([customerId, ...await customerIdsForBuyer(buyer.visitorToken, buyer.userId)])]
    if (mine.length > 0) {
      const upcoming = await db.unsafe(`
        SELECT business_id, reserved_date FROM table_reservations
        WHERE customer_id IN (${mine.map(() => '?').join(', ')}) AND status = 'confirmed' AND reserved_date >= ?
      `, [...mine, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)]).execute() as unknown as Array<{ business_id: number, reserved_date: string }>
      if (upcoming.some(booking => Number(booking.business_id) === Number(business.id) && String(booking.reserved_date) === valid.date))
        return { ok: false as const, status: 409 as const, reason: t('dine_out.reservation_already_that_day'), code: 'reservation_already_that_day' as const }
      if (upcoming.length >= MAX_UPCOMING_RESERVATIONS)
        return { ok: false as const, status: 409 as const, reason: t('dine_out.reservation_too_many', { count: upcoming.length }), code: 'reservation_too_many' as const }
    }

    const seatsFreeAt = await seatsFreeOn(Number(business.id), valid.date)
    if (seatsFreeAt(minuteOfTime(valid.time)) < valid.partySize)
      return { ok: false as const, status: 409 as const, reason: t('dine_out.reservation_time_full') }

    await db.insertInto('table_reservations').values({
      uuid,
      business_id: Number(business.id),
      customer_id: customerId,
      guest_name: valid.guestName,
      guest_phone: valid.guestPhone,
      party_size: valid.partySize,
      reserved_date: valid.date,
      time_slot: valid.time,
      status: 'confirmed',
      confirmation_code: code,
      notes: valid.notes,
    } as never).executeTakeFirst()

    const row = await db.selectFrom('table_reservations')
      .where('uuid', '=', uuid)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown>
    return { ok: true as const, row }
  }, sqliteWriteOptions())

  if (!result.ok)
    return result

  const reservation = shapeReservation(result.row, business.slug, business.name)
  await tellRestaurant('booked', reservation)
  return { ok: true, reservation }
}

/** The booking stands whether or not the alert does, so a failed one is logged and nothing more. */
async function tellRestaurant(event: 'booked' | 'cancelled', reservation: TableReservationView): Promise<void> {
  try {
    await notifyRestaurantReservation(event, reservation)
  }
  catch (error) {
    log.warn('[tipami:reservations] the restaurant could not be alerted', { id: reservation.id, event, error: String(error) })
  }
}

/** How many upcoming confirmed bookings one guest may hold at once, across every restaurant. */
export const MAX_UPCOMING_RESERVATIONS = 4

export async function cancelTableReservation(
  reservationId: number,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, id: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return { ok: false, status: 403, reason: t('dine_out.reservation_not_yours') }

  const existing = await db.selectFrom('table_reservations')
    .where('id', '=', reservationId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!existing)
    return { ok: false, status: 404, reason: t('dine_out.reservation_not_found') }
  if (!existing.customer_id || !customerIds.includes(Number(existing.customer_id)))
    return { ok: false, status: 403, reason: t('dine_out.reservation_not_yours') }
  const currentStatus = String(existing.status ?? 'confirmed')
  if (!['pending', 'confirmed'].includes(currentStatus))
    return { ok: false, status: 409, reason: t('dine_out.reservation_not_cancellable') }

  // The restaurant may have seated the party since the read above.
  const cancelled = await db.updateTable('table_reservations')
    .set({ status: 'cancelled', updated_at: new Date().toISOString() } as never)
    .where('id', '=', reservationId).where('status', 'in', ['pending', 'confirmed'])
    .returning('id').executeTakeFirst()
  if (!cancelled)
    return { ok: false, status: 409, reason: t('dine_out.reservation_not_cancellable') }

  const business = await db.selectFrom('businesses').where('id', '=', Number(existing.business_id)).select(['slug', 'name']).executeTakeFirst()
  await tellRestaurant('cancelled', shapeReservation({ ...existing, status: 'cancelled' }, String(business?.slug ?? ''), String(business?.name ?? '')))
  return { ok: true, id: reservationId }
}

export async function buyerReservations(
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<TableReservationView[]> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return []

  const placeholders = customerIds.map(() => '?').join(', ')
  const rows = await db.unsafe(`
    SELECT tr.*, b.slug AS business_slug, b.name AS business_name, m.timezone AS market_timezone
    FROM table_reservations tr
    JOIN businesses b ON b.id = tr.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE tr.customer_id IN (${placeholders})
    ORDER BY tr.reserved_date DESC, tr.time_slot DESC, tr.id DESC
    LIMIT 40
  `, customerIds).execute() as unknown as Array<Record<string, unknown>>

  return rows.map(row => ({
    ...shapeReservation(row, String(row.business_slug ?? ''), String(row.business_name ?? '')),
    timeZone: marketTimezone(row.market_timezone),
  }))
}

/** Return top dine-out reservable restaurants in a region for the "Most booked" showcase. */
export async function mostBookedDineOut(options: {
  region: Region
  cuisine?: string
  sort?: 'booked' | 'rating' | 'distance'
  limit?: number
}): Promise<MostBookedPlaceView[]> {
  const limit = Math.max(1, Math.min(30, Math.round(Number(options.limit) || 12)))
  const cuisine = String(options.cuisine ?? '').trim().toLowerCase()

  // Ranked over every place in the region before any is left out.
  const { latitude, longitude } = options.region
  const nearest = '(b.latitude - ?) * (b.latitude - ?) + (b.longitude - ?) * (b.longitude - ?) * ?'
  const nearestParams = [latitude, latitude, longitude, longitude, Math.cos(latitude * Math.PI / 180) ** 2]
  const order = {
    booked: 'booking_count DESC, b.rating_average DESC, b.rating_count DESC',
    rating: 'b.rating_average DESC, b.rating_count DESC',
    distance: '',
  }[options.sort ?? 'booked']

  const rows = await db.unsafe(`
    SELECT
      b.id, b.slug, b.name, b.cuisine, b.type, b.city, b.address,
      b.price_tier, b.rating_average, b.rating_count,
      b.latitude, b.longitude, b.is_partner, b.offers_dine_in, b.dining_details_json,
      m.currency,
      COALESCE(r.booking_count, 0) AS booking_count
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    LEFT JOIN (
      SELECT business_id, COUNT(*) AS booking_count
      FROM table_reservations
      WHERE status != 'cancelled'
      GROUP BY business_id
    ) r ON r.business_id = b.id
    WHERE b.deleted_at IS NULL
      AND ${takesReservationsSql}
      AND (? = '' OR instr(lower(COALESCE(b.cuisine, '')), ?) > 0)
      AND b.latitude BETWEEN ? AND ?
      AND b.longitude BETWEEN ? AND ?
    ORDER BY ${order ? `${order}, ` : ''}${nearest}, b.id
    LIMIT ?
  `, [
    cuisine,
    cuisine,
    options.region.latitude - 0.35,
    options.region.latitude + 0.35,
    options.region.longitude - 0.45,
    options.region.longitude + 0.45,
    ...nearestParams,
    limit,
  ]).execute() as unknown as Array<Record<string, unknown>>

  return rows.map((row) => {
    const currency = String(row.currency ?? options.region.currency ?? 'usd')
    const dist = distanceInMeters(
      { latitude: options.region.latitude, longitude: options.region.longitude },
      { latitude: Number(row.latitude), longitude: Number(row.longitude) },
    )
    const visual = visualFor({
      name: row.name,
      slug: row.slug,
      type: row.type,
      cuisine: row.cuisine,
    })

    const point = publicCoordinates(row.latitude, row.longitude, row.type)
    return {
      id: Number(row.id),
      slug: String(row.slug),
      name: String(row.name),
      cuisine: String(row.cuisine ?? ''),
      type: String(row.type ?? 'restaurant'),
      city: String(row.city ?? ''),
      address: publicAddress(row.address, row.type),
      priceTier: Math.max(1, Math.min(4, Number(row.price_tier ?? 2))),
      ratingAverage: Number(Number(row.rating_average ?? 0).toFixed(1)),
      ratingCount: Number(row.rating_count ?? 0),
      latitude: point.latitude,
      longitude: point.longitude,
      distanceMeters: dist,
      distanceLabel: formatDistance(dist, options.region.market === 'los-angeles' ? 'en-US' : 'de-DE'),
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      bookingCount: Number(row.booking_count ?? 0),
      currency,
    }
  })
}

/** Hydrate store photos, names, and real-time open/next-available status for the Multi-Store Carts screen. */
export async function hydrateCartStores(slugs: string[], now = new Date()): Promise<Record<string, HydratedCartStore>> {
  const cleanSlugs = [...new Set(slugs.map(s => String(s).trim()).filter(Boolean))].slice(0, 25)
  if (cleanSlugs.length === 0)
    return {}

  const placeholders = cleanSlugs.map(() => '?').join(', ')
  const businesses = await db.unsafe(`
    SELECT b.id, b.slug, b.name, b.type, b.cuisine, b.offers_delivery, b.offers_pickup, m.currency, m.timezone
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.slug IN (${placeholders}) AND b.deleted_at IS NULL
  `, cleanSlugs).execute() as unknown as Array<Record<string, unknown>>

  if (!businesses.length)
    return {}

  const ids = businesses.map(b => Number(b.id))
  const hoursByBiz = await loadHours(ids)

  const out: Record<string, HydratedCartStore> = {}
  for (const b of businesses) {
    const bizId = Number(b.id)
    const tz = marketTimezone(b.timezone)
    const hours = hoursByBiz.get(bizId) ?? []
    const status = openStatus(hours, tz, now)
    const visual = visualFor({
      name: b.name,
      slug: b.slug,
      type: b.type,
      cuisine: b.cuisine,
    })

    let nextOpenLabel = ''
    let opensInMinutes: number | null = null
    if (status.state === 'closed' && 'opensInMinutes' in status && typeof status.opensInMinutes === 'number') {
      opensInMinutes = status.opensInMinutes
    }
    if (status.state === 'closed' && 'opensAt' in status && typeof status.opensAt === 'number') {
      nextOpenLabel = formatReservationTime(status.opensAt).label.replace(' ', '')
    }

    out[String(b.slug)] = {
      slug: String(b.slug),
      name: String(b.name),
      photo: visual.photo,
      photoBlur: visual.photoBlur,
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      currency: String(b.currency ?? 'usd'),
      openState: status.state,
      statusNote: formatStoreNextAvailable({
        openState: status.state,
        opensInMinutes,
        nextOpenLabel,
      }),
      offersDelivery: Number(b.offers_delivery ?? 0) === 1,
      offersPickup: Number(b.offers_pickup ?? 0) === 1,
    }
  }

  return out
}
