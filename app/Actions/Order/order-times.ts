import type { OpeningInterval, OpenState } from '../Business/hours'
import { isKitchenPaused } from '@stacksjs/commerce/kitchen-status'
import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { addDays, zonedTimeToUtc } from '@stacksjs/datetime'
import { env } from '@stacksjs/env'
import { loadHours, marketTimezone } from '../Business/business-hours'
import { localTime, openMinutesRemaining, openStatus } from '../Business/hours'

export const MINUTE_MS = 60_000
const SLOT_MS = 15 * MINUTE_MS
const BOOKING_DAYS = 7
/** Stripe documents a minimum six-business-day settlement window for SEPA Direct Debit. */
const SEPA_MIN_BUSINESS_DAYS = 6
export const ADVANCE_BOOKING_DAYS = 14

interface OrderSchedule {
  hours: OpeningInterval[]
  timeZone: string
  prepMinutes: number
  pausedUntil?: string | null
  maxBookingDays?: number
}

export interface OrderTimes {
  state: OpenState
  timeZone: string
  days: Array<{ date: string, slots: string[] }>
  sepaEligibleFromDate?: string
}

// Gregorian computus (Meeus/Jones/Butcher). TARGET closes on Good Friday
// and Easter Monday in addition to its four fixed holidays.
function easterSunday(year: number): string {
  const cycle = year % 19
  const century = Math.floor(year / 100)
  const withinCentury = year % 100
  const correction = Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3)
  const epact = (19 * cycle + century - Math.floor(century / 4) - correction + 15) % 30
  const offset = (32 + 2 * (century % 4) + 2 * Math.floor(withinCentury / 4) - epact - (withinCentury % 4)) % 7
  const leap = Math.floor((cycle + 11 * epact + 22 * offset) / 451)
  return new Date(Date.UTC(year, 2, 22 + epact + offset - 7 * leap)).toISOString().slice(0, 10)
}

// https://www.ecb.europa.eu/ecb/contacts/working-hours/html/index.en.html
function isTargetBusinessDay(date: string): boolean {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay()
  if (weekday === 0 || weekday === 6 || ['01-01', '05-01', '12-25', '12-26'].includes(date.slice(5)))
    return false
  if (date.slice(5) < '03-20' || date.slice(5) > '04-26')
    return true
  const easter = easterSunday(Number(date.slice(0, 4)))
  return date !== addDays(easter, -2) && date !== addDays(easter, 1)
}

/** Count TARGET business days after the start through the end of a booking window. */
export function businessDaysBetween(startDate: string, endDate: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate <= startDate)
    return 0

  let count = 0
  let cursor = startDate
  for (let i = 0; i < 60 && cursor < endDate; i++) {
    cursor = addDays(cursor, 1)
    if (isTargetBusinessDay(cursor))
      count += 1
  }
  return count
}

// Stripe standard settlement is T+6 at midnight UTC. T is the submission
// day in Central Europe, even when the restaurant operates in another zone.
// https://docs.stripe.com/payments/sepa-debit#timing
function sepaSettlement(now: Date): Date {
  const bank = localTime(now, 'Europe/Berlin')
  let cursor = bank.minuteOfDay >= 10 * 60 + 30 ? addDays(bank.date, 1) : bank.date
  while (!isTargetBusinessDay(cursor))
    cursor = addDays(cursor, 1)
  for (let remaining = SEPA_MIN_BUSINESS_DAYS; remaining > 0;) {
    cursor = addDays(cursor, 1)
    if (isTargetBusinessDay(cursor))
      remaining--
  }
  return new Date(`${cursor}T00:00:00Z`)
}

export function earliestSepaEligibleDate(now: Date, timeZone: string): string {
  return localTime(sepaSettlement(now), timeZone).date
}

/** Whether a scheduled fulfilment instant leaves enough business days for SEPA Direct Debit settlement. */
export function isSepaAdvanceEligible(scheduledFor: unknown, now = new Date()): boolean {
  if (scheduledFor == null)
    return false
  const instant = typeof scheduledFor === 'string' && scheduledFor.endsWith('Z')
    ? requestedTime(scheduledFor)
    : parseSqlDateTime(scheduledFor)
  if (!instant || instant.valueOf() <= now.valueOf())
    return false

  return instant.valueOf() >= sepaSettlement(now).valueOf()
}

export function sepaAdvanceBookingEnabled(currency: unknown): boolean {
  return String(currency ?? '').toLowerCase() === 'eur' && Boolean(env.TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION)
}

export async function orderSchedule(
  businessId: number,
  timezone: unknown,
  prep: unknown,
  maxBookingDays?: number,
  pausedUntil?: string | null,
): Promise<OrderSchedule> {
  return {
    hours: (await loadHours([businessId])).get(businessId) ?? [],
    timeZone: marketTimezone(timezone),
    prepMinutes: preparationMinutes(prep),
    pausedUntil,
    ...(maxBookingDays && maxBookingDays > BOOKING_DAYS ? { maxBookingDays } : {}),
  }
}

export function preparationMinutes(value: unknown): number {
  const minutes = Number(value ?? 20)
  return Number.isFinite(minutes) ? Math.max(0, Math.min(600, Math.ceil(minutes))) : 20
}

/**
 * How long the kitchen needs right now: its usual prep time plus the bump it
 * set while busy.
 *
 * The one reading of a busy kitchen for the times checkout offers, the times
 * placement accepts and the first estimate, so a slot that is offered is a
 * slot that is accepted.
 */
export function kitchenPrepMinutes(business: { prep_time_minutes?: unknown, busy_prep_bump_minutes?: unknown }): number {
  const bump = Math.max(0, Number(business.busy_prep_bump_minutes ?? 0) || 0)
  return preparationMinutes(preparationMinutes(business.prep_time_minutes) + bump)
}

export { kitchenPrepMinutesSql } from '../../Queries/Order/order-times'

/** Times sent by checkout are concrete UTC instants, including on a DST fold. */
function requestedTime(value: string): Date | null {
  const timestamp = new Date(value)
  return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value ? timestamp : null
}

function earliestSlot(now: Date, prepMinutes: number): number {
  return Math.max(
    (Math.floor(now.valueOf() / SLOT_MS) + 1) * SLOT_MS,
    Math.ceil((now.valueOf() + prepMinutes * MINUTE_MS) / SLOT_MS) * SLOT_MS,
  )
}

function duringPause(schedule: Pick<OrderSchedule, 'pausedUntil'>, time: Date): boolean {
  // A scheduled handoff must be strictly later than the kitchen's cutoff.
  return Boolean(schedule.pausedUntil && time.valueOf() <= Date.parse(schedule.pausedUntil))
}

export function isOrderTimeAvailable(schedule: OrderSchedule, value: string, now: Date): boolean {
  const time = requestedTime(value)
  if (!time || duringPause(schedule, time) || time.valueOf() % SLOT_MS !== 0 || time.valueOf() < earliestSlot(now, schedule.prepMinutes))
    return false

  const bookingDays = schedule.maxBookingDays && schedule.maxBookingDays > BOOKING_DAYS ? schedule.maxBookingDays : BOOKING_DAYS
  const clock = localTime(time, schedule.timeZone)
  return clock.date <= addDays(localTime(now, schedule.timeZone).date, bookingDays)
    && openMinutesRemaining(schedule.hours, clock) > 0
}

/**
 * Whether the kitchen takes an order for as soon as possible right now.
 *
 * Open is not enough: an order a minute before closing, with twenty minutes of
 * prep, is food nobody will cook. While the kitchen closes before an order
 * placed now could be ready, it is closed for immediate orders and only the
 * scheduled slots remain, the same answer the buyer gets after closing time.
 * `openStatus` reads overnight and back-to-back shifts as one stretch, so a
 * shift that runs past midnight is not cut short at 00:00.
 */
export function immediateOrderState(schedule: Pick<OrderSchedule, 'hours' | 'timeZone' | 'prepMinutes' | 'pausedUntil'>, now: Date): OpenState {
  if (isKitchenPaused(schedule.pausedUntil, now))
    return 'closed'
  const status = openStatus(schedule.hours, schedule.timeZone, now)
  return status.state === 'open' && status.closesInMinutes !== undefined && status.closesInMinutes < schedule.prepMinutes
    ? 'closed'
    : status.state
}

export function availableOrderTimes(schedule: OrderSchedule, now: Date): OrderTimes {
  const { hours, timeZone, prepMinutes } = schedule
  const bookingDays = schedule.maxBookingDays && schedule.maxBookingDays > BOOKING_DAYS ? schedule.maxBookingDays : BOOKING_DAYS
  const sepaEligibleFromDate = bookingDays > BOOKING_DAYS ? earliestSepaEligibleDate(now, timeZone) : undefined
  const state = immediateOrderState(schedule, now)
  const days: OrderTimes['days'] = []
  if (!hours.some(interval => !interval.isClosed && interval.closesAt > interval.opensAt))
    return { state, timeZone, days, ...(sepaEligibleFromDate ? { sepaEligibleFromDate } : {}) }

  const endDate = addDays(localTime(now, timeZone).date, bookingDays + 1)
  const end = zonedTimeToUtc(`${endDate}T00:00`, timeZone).valueOf()

  // Step through real instants so skipped local times are never offered and
  // both occurrences of a repeated clock time retain their distinct offsets.
  for (let time = earliestSlot(now, prepMinutes); time < end; time += SLOT_MS) {
    const instant = new Date(time)
    const clock = localTime(instant, timeZone)
    if (duringPause(schedule, instant) || openMinutesRemaining(hours, clock) === 0)
      continue

    const previous = days.at(-1)
    if (previous?.date === clock.date)
      previous.slots.push(instant.toISOString())
    else
      days.push({ date: clock.date, slots: [instant.toISOString()] })
  }

  return { state, timeZone, days, ...(sepaEligibleFromDate ? { sepaEligibleFromDate } : {}) }
}

export async function orderScheduleFor(slug: string): Promise<OrderSchedule | null> {
  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .where('businesses.is_partner', '=', 1)
    .select(['businesses.id', 'businesses.prep_time_minutes', 'businesses.busy_prep_bump_minutes', 'businesses.orders_paused_until', 'businesses.offers_pickup', 'businesses.offers_delivery', 'markets.timezone', 'markets.currency', 'markets.orders_paused'])
    .executeTakeFirst()

  if (!business || Number(business.orders_paused) === 1 || (!Number(business.offers_pickup) && !Number(business.offers_delivery)))
    return null

  const maxBookingDays = sepaAdvanceBookingEnabled(business.currency) ? ADVANCE_BOOKING_DAYS : undefined
  return await orderSchedule(Number(business.id), business.timezone, kitchenPrepMinutes(business), maxBookingDays, String(business.orders_paused_until ?? ''))
}

export async function orderTimesFor(slug: string): Promise<OrderTimes | null> {
  const schedule = await orderScheduleFor(slug)
  return schedule ? availableOrderTimes(schedule, new Date()) : null
}

/** Stored times are only used for kitchen handoffs for ordinary orders. */
export function scheduledHandoff(value: unknown, orderType: unknown): string | null {
  if (value == null || (orderType !== 'PICKUP' && orderType !== 'DELIVERY'))
    return null

  return parseSqlDateTime(value)?.toISOString() ?? null
}
