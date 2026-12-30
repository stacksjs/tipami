import { executeSql, sql } from '@stacksjs/database/runtime'
import type { ReservationCursor } from './reservations'

export function upcomingRestaurantReservations(businessId: number, today: string, date: string | undefined, after: ReservationCursor | null) {
  return executeSql(sql`
    SELECT * FROM table_reservations
    WHERE business_id = ${businessId} AND reserved_date >= ${today} AND status IN ('confirmed', 'seated')
      ${date ? sql`AND reserved_date = ${date}` : sql``}
      ${after ? sql`AND (reserved_date, time_slot, id) > (${after.date}, ${after.time}, ${after.id})` : sql``}
    ORDER BY reserved_date ASC, time_slot ASC, id ASC
    LIMIT 201
  `)
}
