export interface CourierFix {
  latitude: number
  longitude: number
  accuracy?: number
  speed?: number
  heading?: number
  /** When the fix was taken, by the device's clock (epoch milliseconds). */
  timestamp: number
}

/** How far ahead of the server a fix may be stamped before it is a clock problem (app/Actions/Courier/pings.ts). */
export const MAX_CLOCK_AHEAD_MS = 30_000

/**
 * The phone's side of the courier clock contract (app/Actions/Courier/pings.ts).
 *
 * Every ping answer, accepted or refused, carries `serverTime`. The phone keeps
 * `offset = serverTime - its clock when the answer arrived` and stamps each fix
 * with its own time plus the offset, so a clock that runs fast or slow still
 * puts the courier on the map at the right moment.
 */
export interface CourierClock {
  offset: () => number
  /** The server time for a device time. */
  stamp: (deviceTime: number) => number
  /** Learn the offset from an answer's `serverTime`; ignored when absent. */
  observe: (serverTime: unknown, receivedAt?: number) => void
}

/**
 * Below this the measured offset is the request's round trip, not the clock:
 * applying it would move every fix by network jitter and correct nothing.
 */
export const CLOCK_TOLERANCE_MS = 2_000

export function createCourierClock(now: () => number = Date.now, initialOffset = 0): CourierClock {
  let offset = Number.isFinite(initialOffset) ? initialOffset : 0
  return {
    offset: () => offset,
    stamp: deviceTime => Math.floor(deviceTime + offset),
    observe(serverTime, receivedAt = now()) {
      const server = Number(serverTime)
      if (serverTime == null || !Number.isFinite(server) || server <= 0)
        return
      const measured = server - receivedAt
      offset = Math.abs(measured) < CLOCK_TOLERANCE_MS ? 0 : measured
    },
  }
}

export function courierPing(fix: CourierFix, clock?: CourierClock) {
  return {
    latitude: fix.latitude,
    longitude: fix.longitude,
    accuracy: fix.accuracy,
    speed: fix.speed,
    heading: fix.heading,
    recordedAt: clock ? clock.stamp(fix.timestamp) : Math.floor(fix.timestamp),
  }
}

export type CourierPing = ReturnType<typeof courierPing>

/** A `/pings` receipt (app/Actions/Courier/pings.ts `BatchReceipt`). */
export interface CourierBatchReceipt {
  accepted: number
  rejected: number
  refused?: Record<string, number>
  serverTime?: number
}

/** Why a batch was not done, for the caller to act on. */
export type UploadOutcome = 'done' | 'failed' | 'off_shift'

/**
 * Upload recorded fixes in device-time order and advance the durable cursor
 * (device time) only after the server has settled every fix in a batch.
 *
 * A fix refused as `clock_ahead` is not settled: the phone's clock was ahead,
 * so it is re-stamped with the offset the receipt teaches and sent again. Every
 * other refusal is final, and a fix the server already holds is acknowledged
 * as accepted, so resending after a lost answer is harmless.
 *
 * `send` answers with the receipt, or null when the request failed.
 */
export async function uploadCourierRecording(
  fixes: CourierFix[],
  since: number,
  clock: CourierClock,
  send: (positions: CourierPing[]) => Promise<CourierBatchReceipt | null>,
  checkpoint: (deviceTime: number) => Promise<void> | void,
): Promise<UploadOutcome> {
  // The server stores one fix per courier and moment. Keep the last fix for a
  // device time so a batch boundary cannot split that idempotency key.
  const recorded = [...new Map(fixes
    .map(fix => ({ ...fix, timestamp: Math.floor(fix.timestamp) }))
    .filter(fix => Number.isSafeInteger(fix.timestamp) && fix.timestamp > since)
    .map(fix => [fix.timestamp, fix] as const)).values()]
    .sort((first, second) => first.timestamp - second.timestamp)

  let offShift = false
  for (let offset = 0; offset < recorded.length; offset += 500) {
    let pending = recorded.slice(offset, offset + 500)
    // A clock that keeps moving can refuse a resend too; three rounds is
    // plenty for one that is merely wrong, and the cursor waits otherwise.
    for (let round = 0; pending.length && round < 3; round++) {
      const positions = pending.map(fix => courierPing(fix, clock))
      const receipt = await send(positions)
      if (!receipt || receipt.accepted + receipt.rejected !== positions.length)
        return 'failed'
      clock.observe(receipt.serverTime)
      if (receipt.refused?.off_shift)
        offShift = true
      const ahead = receipt.refused?.clock_ahead ?? 0
      if (!ahead) {
        pending = []
        break
      }
      const serverTime = Number(receipt.serverTime)
      if (!Number.isFinite(serverTime))
        return 'failed'
      // The refused ones are those stamped past the server's tolerance.
      pending = pending.filter((_fix, index) => positions[index]!.recordedAt > serverTime + MAX_CLOCK_AHEAD_MS)
      if (pending.length !== ahead)
        return 'failed'
    }
    if (pending.length)
      return 'failed'
    await checkpoint(recorded[Math.min(offset + 500, recorded.length) - 1]!.timestamp)
  }

  return offShift ? 'off_shift' : 'done'
}
