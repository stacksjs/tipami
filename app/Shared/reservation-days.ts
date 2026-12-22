import type { ReservationSlot } from './commerce-extensions'
import { generateReservationSlots, isCalendarDate } from './commerce-extensions'

/** Which days a table can be booked for, and the times each of them offers. */

export const MAX_RESERVATION_DAYS_AHEAD = 60

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/** Today up to the booking horizon, on the restaurant's own calendar. */
export function isReservableDate(date: string, today: string): boolean {
  return isCalendarDate(date) && date >= today && date <= addDays(today, MAX_RESERVATION_DAYS_AHEAD)
}

interface DayInterval { dayOfWeek: number, opensAt: number, closesAt: number, isClosed?: boolean }

/** A restaurant that has not said when it opens is offered over the usual lunch and dinner hours. */
const USUAL_HOURS = { opensAt: 11 * 60 + 30, closesAt: 21 * 60 + 30 }

/**
 * The times bookable on one day: every opening that day, so a lunch and a
 * dinner service both show, and none on a day the restaurant is closed.
 */
export function reservationSlotsForDay(hours: DayInterval[], date: string, input: {
  partySize: number
  nowMinute?: number | null
  slotCapacity: number
  use24Hour?: boolean
  bookedByTime?: Record<string, number>
}): ReservationSlot[] {
  const dayOfWeek = new Date(`${date}T12:00:00Z`).getUTCDay()
  const openings = hours.length === 0
    ? [USUAL_HOURS]
    : hours.filter(opening => opening.dayOfWeek === dayOfWeek && !opening.isClosed)

  const byTime = new Map<string, ReservationSlot>()
  for (const { opensAt, closesAt } of openings) {
    const openMinute = Math.max(0, Math.min(23 * 60, opensAt))
    const closeMinute = Math.max(openMinute + 30, Math.min(23 * 60 + 30, closesAt))
    for (const slot of generateReservationSlots({ ...input, date, openMinute, closeMinute, stepMinutes: 30 }))
      byTime.set(slot.time, slot)
  }
  return [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time))
}
