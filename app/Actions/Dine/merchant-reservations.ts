import type { TableReservationView } from './reservations'
import { isCalendarDate } from '@stacksjs/datetime/calendar'
import { upcomingRestaurantReservations } from '../../Queries/Dine/merchant-reservations'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { marketTimezone } from '../Business/business-hours'
import { t, translateFor } from '../Locale/translate'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'
import { diningProfileFor, reservationCursor, shapeReservation, todayIsoInZone } from './reservations'

/** The restaurant's side of a table booking: who is coming, and what became of them. */

export type ReservationStatus = 'confirmed' | 'seated' | 'completed' | 'cancelled' | 'no_show'

/** What a restaurant may do with a booking, by where it stands. Anything else is over. */
const NEXT: Partial<Record<ReservationStatus, ReservationStatus[]>> = {
  confirmed: ['seated', 'no_show', 'cancelled'],
  seated: ['completed'],
}

async function restaurantFor(slug: string) {
  return await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .select([
      'businesses.id', 'businesses.slug', 'businesses.name', 'businesses.type', 'businesses.is_partner',
      'businesses.offers_dine_in', 'businesses.dining_details_json', 'markets.timezone',
    ] as never)
    .executeTakeFirst() as unknown as ({ id: number, slug: string, name: string, timezone: string | null } & Record<string, unknown>) | undefined
}

/** Everybody still expected or at a table, from today on, soonest first. */
export async function restaurantReservations(slug: string, now = new Date(), page: { date?: string, after?: string } = {}): Promise<{ accepting: boolean, today: string, reservations: TableReservationView[], nextCursor: string | null } | null> {
  const restaurant = await restaurantFor(slug)
  if (!restaurant)
    return null

  const today = todayIsoInZone(marketTimezone(restaurant.timezone), now)
  const date = isCalendarDate(page.date) ? page.date : undefined
  const after = reservationCursor(page.after)
  const rows = await upcomingRestaurantReservations(Number(restaurant.id), today, date, after)
  const last = rows[199]

  return {
    accepting: diningProfileFor(restaurant).reservationOffer.enabled,
    today,
    nextCursor: rows.length > 200 && last ? `${last.reserved_date}T${last.time_slot}#${last.id}` : null,
    reservations: rows.slice(0, 200).map(row => shapeReservation(row, restaurant.slug, restaurant.name)),
  }
}

// Keep the booking on the restaurant's wall clock, wherever the recipient is.
export function cancellationDetail(reservation: Pick<TableReservationView, 'reservedDate' | 'timeSlot' | 'businessName'>, locale: string): string {
  const when = new Date(`${reservation.reservedDate}T${reservation.timeSlot}:00Z`)
  const valid = Number.isFinite(when.valueOf())
  return translateFor('reservations.guest_cancelled_body', locale, {
    name: reservation.businessName,
    date: valid ? when.toLocaleDateString(locale, { dateStyle: 'medium', timeZone: 'UTC' }) : reservation.reservedDate,
    time: valid ? when.toLocaleTimeString(locale, { timeStyle: 'short', timeZone: 'UTC' }) : reservation.timeSlot,
  })
}

export async function advanceReservation(slug: string, uuid: string, next: unknown): Promise<{ ok: true, reservation: TableReservationView } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const restaurant = await restaurantFor(slug)
  if (!restaurant)
    return { ok: false, status: 404, reason: t('replies.business_not_found') }
  const checked = await validateActionPayload({ status: next }, { status: 'reservation-status' })
  if (!checked.valid)
    return { ok: false, status: 422, reason: t('reservations.status_invalid') }
  const nextStatus = String(checked.validated.status) as ReservationStatus

  const moved = await db.transaction(async () => {
    const row = await db.selectFrom('table_reservations')
      .where('uuid', '=', uuid)
      .where('business_id', '=', Number(restaurant.id))
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined
    if (!row)
      return { ok: false as const, status: 404 as const, reason: t('dine_out.reservation_not_found') }
    if (!NEXT[String(row.status) as ReservationStatus]?.includes(nextStatus))
      return { ok: false as const, status: 409 as const, reason: t('reservations.status_moved_on') }

    await db.updateTable('table_reservations')
      .set({ status: nextStatus, updated_at: new Date().toISOString() } as never)
      .where('id', '=', Number(row.id))
      .execute()
    return { ok: true as const, row: { ...row, status: nextStatus } as Record<string, unknown> }
  }, sqliteWriteOptions())
  if (!moved.ok)
    return moved

  const reservation = shapeReservation(moved.row, restaurant.slug, restaurant.name)
  // Only the restaurant calling it off is news to the guest.
  if (nextStatus === 'cancelled') {
    await notifyBuyerOrderMilestone({
      orderId: 0,
      customerId: moved.row.customer_id == null ? null : Number(moved.row.customer_id),
      trackingToken: '',
      businessName: restaurant.name,
      stage: `reservation_cancelled_${uuid}`,
      headline: locale => translateFor('reservations.guest_cancelled_title', locale, { name: restaurant.name }),
      detail: locale => cancellationDetail(reservation, locale),
    }).catch(() => undefined)
  }
  return { ok: true, reservation }
}
