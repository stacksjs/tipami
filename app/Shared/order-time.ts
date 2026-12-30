import { addDays, todayIn } from '@stacksjs/datetime/calendar'
import { isoInZone, possibleInstants } from '@stacksjs/datetime/zone'
import { orderInstant } from '../Actions/Order/arrival-window'

function orderTimeLocale(): string {
  return globalThis.document?.documentElement?.lang || 'en'
}

export function placedOrderDate(value: unknown, timeZone: string, locale = orderTimeLocale()): { datetime: string, label: string } | null {
  const instant = orderInstant(value)
  if (instant === null)
    return null

  return {
    datetime: new Date(instant).toISOString(),
    label: new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium' }).format(instant),
  }
}

export function scheduledTimeLabel(instant: string, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant))
}

export function orderDayLabel(instant: string, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(new Date(instant))
}

/** A pickup date is already in the merchant's calendar. Format it without shifting the day. */
export function pickupDayLabel(date: string | null | undefined, locale = orderTimeLocale()): string {
  return date ? orderDayLabel(`${date}T12:00:00Z`, 'UTC', locale) : ''
}

/**
 * When a table is booked: "Thu, Dec 24 at 7:30 PM". The day and the time are on
 * the restaurant's own wall clock, so they are written out as they are and
 * never moved into the reader's zone.
 */
export function reservationTimeLabel(date: string | null | undefined, time: string | null | undefined, locale = orderTimeLocale()): string {
  const at = new Date(`${date}T${time}:00Z`)
  if (Number.isNaN(at.valueOf()))
    return [date, time].filter(Boolean).join(' ')
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at)
}

export function orderSlotLabel(instant: string, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant))
}

/** A time of day and nothing else: "11:30 AM", in the place's zone, or the reader's without one. */
export function clockLabel(instant: string | number, timeZone?: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(instant))
}

/**
 * A stretch of time: "12:05-12:35 PM", or "11:46 AM-12:15 PM" across noon.
 *
 * Built from parts rather than `formatRange`, which joins the two ends with a
 * dash this app does not print, and repeats "PM" where once is enough.
 *
 * The language is the page's. The server names it instead, since it writes
 * the same line for a lock screen and has no page to read it from.
 */
export function timeWindowLabel(start: string, end: string, timeZone: string, locale = orderTimeLocale()): string {
  const format = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' })
  const parts = (instant: string) => format.formatToParts(new Date(instant))
  const ambiguous = (value: string) => possibleInstants(isoInZone(new Date(value), timeZone).slice(0, 19), timeZone).length > 1
  if (ambiguous(start) || ambiguous(end)) {
    const distinct = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'shortOffset' })
    return `${distinct.format(new Date(start))} - ${distinct.format(new Date(end))}`
  }
  const from = parts(start)
  const to = parts(end)
  const period = (list: Intl.DateTimeFormatPart[]) => list.find(part => part.type === 'dayPeriod')?.value ?? ''
  const text = (list: Intl.DateTimeFormatPart[]) => list.map(part => part.value).join('')

  if (period(from) && period(from) === period(to)) {
    const bare = from.filter(part => part.type !== 'dayPeriod').map(part => part.value).join('').trim()
    return `${bare}-${text(to)}`
  }

  return `${text(from)}-${text(to)}`
}

/**
 * A day as a chip says it: which day relative to now, and its date.
 *
 * `relative` is 'today', 'tomorrow' or null, left as a key for the caller to
 * translate. "Today" is today where the restaurant is, since that is whose
 * opening hours the slots come from.
 */
export function dayChip(instant: string, timeZone: string, now = new Date()): { relative: 'today' | 'tomorrow' | null, weekday: string, date: string } {
  const at = new Date(instant)
  const key = todayIn(timeZone, at)
  const today = todayIn(timeZone, now)
  const relative = key === today
    ? 'today'
    : key === addDays(today, 1) ? 'tomorrow' : null

  return {
    relative,
    weekday: new Intl.DateTimeFormat(orderTimeLocale(), { timeZone, weekday: 'short' }).format(at),
    date: new Intl.DateTimeFormat(orderTimeLocale(), { timeZone, month: 'short', day: 'numeric' }).format(at),
  }
}
