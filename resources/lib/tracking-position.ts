import type { TrackingPosition } from '../../app/Actions/Order/api'

/**
 * Apply an `order:position` event to the tracking snapshot a page shows.
 *
 * A courier's ping sends the courier's card, the road leg and the estimate,
 * computed by the server under the snapshot's own privacy rule (see
 * `trackingPosition` in app/Actions/Order/api.ts). The page moves the courier
 * in place; only `order:changed` means reading the whole order again.
 *
 * Returns the next snapshot, the same one when the event is older than what
 * is shown, or null when the event cannot be applied and the page should read
 * the order instead.
 */
interface PositionedSnapshot {
  courier: TrackingPosition['courier']
  roadLeg: number | null
  arrival: TrackingPosition['arrival']
  stop: { etaAt: unknown, nearby: boolean } | null
}

export function applyTrackingPosition<T extends PositionedSnapshot>(snapshot: T | null, event: unknown): T | null {
  if (!snapshot || !isTrackingPosition(event))
    return null

  const shown = snapshot.courier
  const next = event.courier
  // A different courier, or one where there was none, is a new assignment:
  // its own change, read with everything that comes with it.
  if ((shown?.assignment ?? null) !== (next?.assignment ?? null))
    return null
  if (next?.lastPingAt) {
    // A hidden position has no timestamp to compare with a delayed event.
    // Confirm sharing on the order before displaying coordinates again.
    const previous = Date.parse(shown?.lastPingAt ?? '')
    const received = Date.parse(next.lastPingAt)
    if (!Number.isFinite(previous) || !Number.isFinite(received))
      return null
    // A replay must never restart the map's visibility timer.
    if (received <= previous)
      return snapshot
  }
  else if (next && (next.latitude !== null || next.longitude !== null)) {
    return null
  }

  return {
    ...snapshot,
    courier: next,
    roadLeg: event.roadLeg,
    arrival: event.arrival,
    stop: snapshot.stop ? { ...snapshot.stop, etaAt: event.etaAt, nearby: event.nearby } : null,
  }
}

function isTrackingPosition(value: unknown): value is TrackingPosition {
  if (!value || typeof value !== 'object')
    return false
  const event = value as Record<string, unknown>
  return 'courier' in event && 'roadLeg' in event && 'arrival' in event && typeof event.nearby === 'boolean'
    && (event.courier === null || typeof event.courier === 'object')
}

/** One pending fix per snapshot read. A replay cannot renew the expiry clock or undo a hidden position. */
export function createTrackingPositionBuffer() {
  let pending: TrackingPosition | undefined
  let receivedAt = 0
  return {
    push(event: unknown, now = Date.now()): boolean {
      if (!isTrackingPosition(event))
        return false
      const next = event.courier
      const prior = pending?.courier
      if (pending && next?.lastPingAt && prior?.assignment === next.assignment) {
        if (!prior?.lastPingAt || Date.parse(next.lastPingAt) <= Date.parse(prior.lastPingAt))
          return true
      }
      pending = event
      receivedAt = now
      return true
    },
    take(now = Date.now()): TrackingPosition | null | undefined {
      const event = pending
      pending = undefined
      if (!event?.courier?.lastPingAt)
        return event
      const remaining = event.courier.positionValidForMs - Math.max(0, now - receivedAt)
      if (!(remaining > 0))
        return null
      return { ...event, courier: { ...event.courier, positionValidForMs: remaining } }
    },
    clear() {
      pending = undefined
    },
  }
}

/** Bound both the request and its response body, even if a host ignores fetch cancellation. */
export async function readTrackingBeforeDeadline<T>(
  page: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 12_000,
): Promise<T> {
  page.throwIfAborted()
  const deadline = new AbortController()
  const signal = AbortSignal.any([page, deadline.signal])
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  try {
    return await new Promise<T>((resolve, reject) => {
      signal.onabort = () => reject(signal.reason)
      read(signal).then(resolve, reject)
    })
  }
  finally {
    clearTimeout(timer)
    signal.onabort = null
  }
}
