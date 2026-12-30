import { describe, expect, test } from 'bun:test'
import { applyTrackingPosition, createTrackingPositionBuffer, readTrackingBeforeDeadline } from '../../resources/lib/tracking-position'

/**
 * How a tracking page applies an `order:position` event: in place, and only
 * when the event is about the courier already shown.
 */
const courier = (lastPingAt: string, latitude = 34.04) => ({
  name: 'A Courier',
  assignment: 7,
  latitude,
  longitude: -118.43,
  heading: 90,
  lastPingAt,
  positionValidForMs: 120_000,
})

const snapshot = {
  status: 'OUT_FOR_DELIVERY',
  courier: courier('2026-12-20T12:00:00.000Z'),
  roadLeg: 3,
  arrival: null,
  stop: { type: 'dropoff', status: 'en_route', etaAt: '2026-12-20T12:20:00.000Z', arrivedAt: null, nearby: false },
}

describe('applyTrackingPosition', () => {
  test('moves the courier and the estimate, leaving the rest of the order alone', () => {
    const event = { courier: courier('2026-12-20T12:00:05.000Z', 34.05), roadLeg: 3, etaAt: '2026-12-20T12:18:00.000Z', nearby: true, arrival: null }

    expect(applyTrackingPosition(snapshot, event)).toEqual({
      ...snapshot,
      courier: event.courier,
      stop: { ...snapshot.stop, etaAt: event.etaAt, nearby: true },
    })
  })

  test('hides the courier when the server no longer shares the position', () => {
    const hidden = { ...courier('2026-12-20T12:00:05.000Z'), latitude: null, longitude: null, heading: null, lastPingAt: null, positionValidForMs: 0 }

    expect(applyTrackingPosition(snapshot, { courier: hidden, roadLeg: null, etaAt: null, nearby: false, arrival: null })?.courier).toEqual(hidden)
  })

  test('a delayed position cannot reveal a hidden courier without checking the order', () => {
    const hidden = { ...snapshot.courier, latitude: null, longitude: null, heading: null, lastPingAt: null, positionValidForMs: 0 }
    const current = applyTrackingPosition(snapshot, { courier: hidden, roadLeg: null, etaAt: null, nearby: false, arrival: null })
    expect(current?.courier).toEqual(hidden)
    const delayed = { courier: snapshot.courier, roadLeg: 3, etaAt: null, nearby: true, arrival: null }
    expect(applyTrackingPosition(current, delayed)).toBeNull()
    for (const lastPingAt of [null, 'invalid'])
      expect(applyTrackingPosition(snapshot, { ...delayed, courier: { ...delayed.courier, lastPingAt } })).toBeNull()
  })

  test('replaying the same fix cannot renew its visibility after expiry', () => {
    const event = { courier: { ...snapshot.courier }, roadLeg: 3, etaAt: null, nearby: true, arrival: null }
    expect(applyTrackingPosition(snapshot, event)).toBe(snapshot)
  })

  test('keeps a newer position than the event', () => {
    const event = { courier: courier('2026-12-20T11:59:55.000Z', 34.03), roadLeg: 3, etaAt: null, nearby: false, arrival: null }

    expect(applyTrackingPosition(snapshot, event)).toBe(snapshot)
  })

  test('reads the order instead for a new courier or a reply that is not a position', () => {
    expect(applyTrackingPosition(snapshot, { courier: { ...courier('2026-12-20T12:00:05.000Z'), assignment: 8 }, roadLeg: null, etaAt: null, nearby: false, arrival: null })).toBeNull()
    expect(applyTrackingPosition(snapshot, null)).toBeNull()
    expect(applyTrackingPosition(snapshot, { courier: 'here' })).toBeNull()
    expect(applyTrackingPosition(null, { courier: null, roadLeg: null, etaAt: null, nearby: false, arrival: null })).toBeNull()
  })
})

describe('tracking refreshes', () => {
  const ping = { courier: courier('2026-12-20T12:00:05.000Z', 34.05), roadLeg: 3, etaAt: null, nearby: true, arrival: null }

  test('retains a final fix during a slow snapshot without extending its visibility', async () => {
    const pending = createTrackingPositionBuffer()
    const read = readTrackingBeforeDeadline(new AbortController().signal, async () => snapshot)
    pending.push(ping, 100)
    pending.push({ ...ping, courier: snapshot.courier }, 200)
    const refreshed = applyTrackingPosition(await read, pending.take(1100))
    expect(refreshed?.courier).toEqual({ ...ping.courier, positionValidForMs: 119_000 })
    expect(pending.take()).toBeUndefined()
  })

  test('a delayed fix cannot undo a privacy change, cross accounts or outlast its deadline', () => {
    const pending = createTrackingPositionBuffer()
    const hidden = { ...ping.courier, lastPingAt: null, latitude: null, longitude: null, heading: null, positionValidForMs: 0 }
    pending.push({ ...ping, courier: hidden })
    pending.push(ping)
    expect(applyTrackingPosition(snapshot, pending.take())?.courier).toEqual(hidden)
    pending.push(ping)
    pending.clear()
    expect(pending.take()).toBeUndefined()
    pending.push(ping, 0)
    expect(pending.take(120_000)).toBeNull()
  })

  test('times out an unanswered read without cancelling the page or a retry', async () => {
    const page = new AbortController()
    let cancelled = false
    const read = readTrackingBeforeDeadline(page.signal, signal => new Promise(() => {
      signal.addEventListener('abort', () => { cancelled = true })
    }), 10)
    await expect(read).rejects.toThrow()
    expect(cancelled).toBe(true)
    expect(page.signal.aborted).toBe(false)
    expect(await readTrackingBeforeDeadline(page.signal, async () => snapshot)).toBe(snapshot)
    const teardown = readTrackingBeforeDeadline(page.signal, () => new Promise(() => {}))
    page.abort()
    await expect(teardown).rejects.toThrow()
  })
})
