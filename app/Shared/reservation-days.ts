import { reservationSlotsForDay as serviceSlots } from '@stacksjs/commerce/reservations'
import { addDays, isCalendarDate } from '@stacksjs/datetime/calendar'
import type { ReservationSlot } from './commerce-extensions'

export { addDays }
/** Which days a table can be booked for, and the times each of them offers. */

export const MAX_RESERVATION_DAYS_AHEAD = 60

/** Today up to the booking horizon, on the restaurant's own calendar. */
export function isReservableDate(date: string, today: string): boolean {
  return isCalendarDate(date) && date >= today && date <= addDays(today, MAX_RESERVATION_DAYS_AHEAD)
}

/** How long a party keeps its table. */
export const SITTING_MINUTES = 90

/** Six tables of four, for a restaurant that has not set up its own. */
const ASSUMED_TABLES = [4, 4, 4, 4, 4, 4]

export interface Sitting { startMinute: number, partySize: number }

/** The seats left at tables nobody has, once each party has the smallest table it fits, or several when none does. */
function seatsBeyond(tables: readonly number[], parties: readonly number[]): number {
  const free = [...tables].sort((a, b) => a - b)
  for (const party of [...parties].sort((a, b) => b - a)) {
    const fits = free.findIndex(seats => seats >= party)
    if (fits >= 0) {
      free.splice(fits, 1)
      continue
    }
    for (let waiting = party; waiting > 0 && free.length > 0;)
      waiting -= free.pop()!
  }
  return free.reduce((sum, seats) => sum + seats, 0)
}

/**
 * How many seats a party can have from `startMinute` until it leaves: the
 * fewest free at any moment of its sitting. `tables` is null when the
 * restaurant has not set any up, which is not the same as having none in use.
 */
export function seatsFreeFor(tables: readonly number[] | null, sittings: readonly Sitting[], startMinute: number): number {
  const room = tables ?? ASSUMED_TABLES
  const overlapping = sittings.filter(sitting => Math.abs(sitting.startMinute - startMinute) < SITTING_MINUTES)
  // The room only gets fuller when a party sits down, so those are the moments to look at.
  const moments = [startMinute, ...overlapping.map(sitting => sitting.startMinute).filter(minute => minute > startMinute)]
  return Math.min(...moments.map(moment => seatsBeyond(room, overlapping
    .filter(sitting => sitting.startMinute <= moment && moment < sitting.startMinute + SITTING_MINUTES)
    .map(sitting => sitting.partySize))))
}

interface DayInterval { dayOfWeek: number, opensAt: number, closesAt: number, isClosed?: boolean }

export function reservationSlotsForDay(hours: DayInterval[], date: string, input: {
  partySize: number
  timeZone?: string
  nowMinute?: number | null
  seatsFreeAt: (minute: number) => number
  use24Hour?: boolean
}): ReservationSlot[] {
  return serviceSlots(hours, { ...input, date, sittingMinutes: SITTING_MINUTES })
}
