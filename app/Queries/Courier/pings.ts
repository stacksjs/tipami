import type { CourierPosition } from '../../Actions/Courier/pings'
import { executeSql, sql } from '@stacksjs/database/runtime'

export function deleteExpiredPings(cutoff: string, batchSize: number) {
  return executeSql<{ id: number }>(sql`
    DELETE FROM courier_pings WHERE id IN (
      SELECT id FROM courier_pings WHERE recorded_at < ${cutoff} ORDER BY recorded_at LIMIT ${batchSize}
    )
    RETURNING id
  `)
}

export function routesForPingWindow(courierId: number, start: string, end: string) {
  return executeSql<{
    id: number, started_at: string | null, completed_at: string | null, status: string, vehicle_type: string | null
  }>(sql`
    SELECT id, started_at, completed_at, status, vehicle_type FROM delivery_routes
    WHERE courier_id = ${courierId} AND (status = 'active' OR (julianday(started_at) <= julianday(${end}) AND julianday(completed_at) >= julianday(${start})))
    ORDER BY id DESC
  `)
}

/** Keep the first fix received from each courier for any given moment. */
export function storeHistory(courierId: number, position: CourierPosition, routeId: number | null) {
  const now = new Date().toISOString()
  return executeSql(sql`
    INSERT INTO courier_pings (uuid, courier_id, delivery_route_id, latitude, longitude, accuracy, speed, heading, recorded_at, created_at, updated_at)
    VALUES (${crypto.randomUUID()}, ${courierId}, ${routeId}, ${position.latitude}, ${position.longitude}, ${position.accuracy ?? null},
      ${position.speed ?? null}, ${position.heading ?? null}, ${position.recordedAt}, ${now}, ${now})
    ON CONFLICT (courier_id, recorded_at) DO NOTHING
  `)
}
