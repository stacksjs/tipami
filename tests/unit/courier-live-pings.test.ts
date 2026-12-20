import { describe, expect, test } from 'bun:test'
import { coalesceFixes, createLivePings, distanceMeters, HEARTBEAT_MS, MIN_DISTANCE_M } from '../../resources/functions/courier-live-pings'
import { createCourierClock } from '../../resources/functions/courier-recording'

/**
 * Live positions from the web courier console: sent when the courier moves,
 * a heartbeat when parked, retried when lost, never silently dropped.
 */

const at = (latitude: number, timestamp: number) => ({ latitude, longitude: -118.49, timestamp })
// About 11 m of latitude.
const step = 0.0001

function server(answer: (path: string, body: any) => Response | Promise<Response>) {
  const calls: Array<{ path: string, body: any }> = []
  return {
    calls,
    send: async (path: string, body: unknown) => {
      calls.push({ path, body })
      return await answer(path, body)
    },
  }
}

const receipt = (positions: unknown[], extra: Record<string, unknown> = {}) =>
  Response.json({ data: { ok: true, accepted: positions.length, rejected: 0, refused: {}, serverTime: Date.now(), ...extra } })

describe('web courier live pings', () => {
  test('a parked courier sends a heartbeat, not a fix every five seconds', async () => {
    let clock = 1_000_000
    const { calls, send } = server(() => Response.json({ data: { ok: true, serverTime: Date.now() } }))
    const live = createLivePings({ url: '/api/courier/1', clock: createCourierClock(), send, now: () => clock })

    live.report(at(34.0, clock))
    for (let second = 5; second < 60; second += 5) {
      clock += 5_000
      live.report(at(34.0 + step / 4, clock))
    }
    expect(calls).toHaveLength(1)

    clock += 5_000
    live.report(at(34.0, clock))
    expect(calls).toHaveLength(2)
    expect(HEARTBEAT_MS).toBeLessThan(120_000)

    clock += 5_000
    live.report(at(34.0 + 2 * step, clock))
    expect(distanceMeters(at(34, 0), at(34 + 2 * step, 0))).toBeGreaterThan(MIN_DISTANCE_M)
    expect(calls).toHaveLength(3)
    await live.stop()
  })

  test('a lost fix is retried through the batch endpoint, and flushed when sharing stops', async () => {
    let online = false
    let clock = 1_000_000
    const { calls, send } = server((path, body) => {
      if (!online)
        throw new TypeError('offline')
      return path.endsWith('/pings') ? receipt(body.positions) : Response.json({ data: { ok: true, serverTime: Date.now() } })
    })
    const live = createLivePings({ url: '/api/courier/1', clock: createCourierClock(), send, now: () => clock })
    live.report(at(34.0, 900_000))
    clock += 6_000
    live.report(at(34.001, 906_000))
    await Bun.sleep(5)
    expect(live.queued()).toHaveLength(2)

    online = true
    await live.stop()
    expect(live.queued()).toEqual([])
    const batch = calls.at(-1)!
    expect(batch.path).toBe('/api/courier/1/pings')
    expect(batch.body.positions.map((position: { recordedAt: number }) => position.recordedAt)).toEqual([900_000, 906_000])
  })

  test('off shift stops sending, and any other refusal is final', async () => {
    let code = 'too_vague'
    let clock = 1_000_000
    const { calls, send } = server(() => Response.json({ message: 'refused', code, serverTime: Date.now() }, { status: 422 }))
    let ended = 0
    const live = createLivePings({ url: '/api/courier/1', clock: createCourierClock(), send, now: () => clock, onOffShift: () => ended++ })
    live.report(at(34.0, clock))
    await Bun.sleep(5)
    expect(live.queued()).toEqual([])
    code = 'off_shift'
    clock += 6_000
    live.report(at(34.01, clock))
    await Bun.sleep(5)
    expect(ended).toBe(1)
    clock += 60_000
    live.report(at(34.02, clock))
    expect(calls).toHaveLength(2)
    expect(live.isOffShift()).toBe(true)
  })

  test('a full queue merges the older parked fixes away and keeps the newest', () => {
    const queue = [
      ...Array.from({ length: 150 }, (_, index) => at(34.0, index)),
      ...Array.from({ length: 100 }, (_, index) => at(34.0 + (index + 1) * step * 3, 150 + index)),
    ]
    coalesceFixes(queue, 200)
    expect(queue).toHaveLength(200)
    expect(queue.at(-1)!.timestamp).toBe(249)
    expect(queue.filter(fix => fix.timestamp >= 150)).toHaveLength(100)
    expect(queue[0]!.timestamp).toBe(0)
  })

  test('the clock offset from an answer stamps the next fix', async () => {
    let clock = 1_000_000
    const realNow = Date.now()
    const ahead = 120_000
    const courierClock = createCourierClock(() => Date.now() + ahead)
    const { calls, send } = server(() => Response.json({ data: { ok: true, serverTime: realNow, clockSkewMs: ahead } }))
    const live = createLivePings({ url: '/api/courier/1', clock: courierClock, send, now: () => clock })
    live.report(at(34.0, realNow + ahead))
    await Bun.sleep(5)
    clock += 6_000
    live.report(at(34.01, realNow + ahead + 6_000))
    await Bun.sleep(5)
    expect(Math.abs(calls[1]!.body.recordedAt - (realNow + 6_000))).toBeLessThan(1_000)
    await live.stop()
  })
})
