import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { createCourierClock, MAX_CLOCK_AHEAD_MS, uploadCourierRecording } from '../../resources/functions/courier-recording'
import { BACKGROUND_UPLOAD_INTERVAL_MS, courierRecordingPower, nativeCourierLocation, runNativeCourierLocation } from '../../resources/functions/native-courier-location'

/**
 * The courier's GPS on the phone: it follows the shift and the delivery leg,
 * keeps uploading while the phone is locked, and stamps fixes on the
 * server's clock (app/Actions/Courier/pings.ts).
 */

function fakeHost(options: { powerModes?: boolean, state?: 'active' | 'background' } = {}) {
  const storage = new Map<string, unknown>()
  const calls: Array<[string, unknown]> = []
  const fixes: Array<{ latitude: number, longitude: number, timestamp: number }> = []
  let recording = ''
  let appState = options.state ?? 'active'
  let onState: (state: string) => void = () => {}
  const host = {
    platform: 'ios',
    capabilities: {
      locationRecordingOwnership: true,
      locationRecordingIntentIdentity: true,
      storageCompareAndSet: true,
      storageSetIfAbsent: true,
      locationRecordingPowerMode: options.powerModes ?? true,
    },
    crypto: { randomUUID: async () => crypto.randomUUID() },
    storage: {
      get: async (key: string) => storage.get(key) ?? null,
      async setIfAbsent(key: string, value: unknown) {
        if (storage.has(key))
          return false
        storage.set(key, value)
        return true
      },
      async compareAndSet(key: string, before: unknown, value: unknown) {
        if (storage.get(key) !== before)
          return false
        storage.set(key, value)
        return true
      },
    },
    lifecycle: {
      getState: () => appState,
      onStateChange(callback: (state: string) => void) {
        onState = callback
        return () => { onState = () => {} }
      },
    },
    location: {
      async startRecording(options: { recordingId: string }) {
        calls.push(['startRecording', options])
        recording = options.recordingId
        return { id: recording, active: true }
      },
      async setRecordingPowerMode(options: { expectedId: string, powerMode: string }) {
        calls.push(['setRecordingPowerMode', options])
        return { id: options.expectedId, active: true, powerMode: options.powerMode }
      },
      async stopRecording({ expectedId }: { expectedId: string }) {
        calls.push(['stopRecording', expectedId])
        recording = ''
        return { id: expectedId, active: false }
      },
      getRecordingState: async ({ expectedId }: { expectedId: string }) => ({ id: expectedId, active: expectedId === recording }),
      readRecording: async ({ since = 0 }: { since?: number }) => fixes.filter(fix => fix.timestamp > since),
      acknowledgeRecording: async () => true,
    },
  } as unknown as NativeCraft
  return {
    host,
    calls,
    fixes,
    storage,
    background() {
      appState = 'background'
      onState(appState)
    },
  }
}

const session = { scope: 'session:courier', current: async () => true, send: async () => ({ ok: true, status: 200, body: {} }) }

describe('native courier location', () => {
  test('records coarsely between legs and at full accuracy on one', async () => {
    const { host, calls } = fakeHost()
    const journal = nativeCourierLocation(host, 'https://tipami.example.invalid')
    await journal.start(7, session)
    expect(calls[0]).toEqual(['startRecording', expect.objectContaining({ enableHighAccuracy: false, powerMode: 'saver' })])
    const id = (calls[0]![1] as { recordingId: string }).recordingId

    await journal.setLeg(7, true)
    await journal.setLeg(7, true)
    await journal.setLeg(7, false)
    expect(calls.slice(1)).toEqual([
      ['setRecordingPowerMode', { expectedId: id, powerMode: 'auto' }],
      ['setRecordingPowerMode', { expectedId: id, powerMode: 'saver' }],
    ])
    expect(courierRecordingPower(true)).toEqual({ enableHighAccuracy: true, powerMode: 'auto' })
  })

  test('an older host without power modes still records, at the accuracy of the leg', async () => {
    const { host, calls } = fakeHost({ powerModes: false })
    const journal = nativeCourierLocation(host, 'https://tipami.example.invalid')
    await journal.start(7, session, true)
    expect(calls[0]![1]).not.toHaveProperty('powerMode')
    expect(calls[0]![1]).toMatchObject({ enableHighAccuracy: true })
    await journal.setLeg(7, false)
    expect(calls.filter(([name]) => name === 'setRecordingPowerMode')).toEqual([])
  })

  test('ending the shift stops the courier’s recording', async () => {
    const { host, calls } = fakeHost()
    const journal = nativeCourierLocation(host, 'https://tipami.example.invalid')
    await journal.start(7, session)
    await journal.stopCourier(8)
    expect(calls.some(([name]) => name === 'stopRecording')).toBe(false)
    await journal.stopCourier(7)
    expect(calls.at(-1)![0]).toBe('stopRecording')
    expect((await journal.records()).every(entry => entry.phase === 'stopped')).toBe(true)
  })

  test('keeps uploading while the phone is locked, and stops recording once the server says off shift', async () => {
    const { host, calls, fixes, background } = fakeHost()
    const origin = 'https://tipami.example.invalid'
    await nativeCourierLocation(host, origin).start(7, session)
    const sent: number[][] = []
    let offShift = false
    const api = {
      origin,
      async bindSession() {
        return {
          ...session,
          async send(path: string, _method?: string, body?: any) {
            if (path === '/api/me')
              return { ok: true, status: 200, body: { data: { courier: { id: 7 } } } }
            const times = body.positions.map((position: { recordedAt: number }) => position.recordedAt)
            sent.push(times)
            return { ok: true, status: 200, body: { data: {
              accepted: offShift ? 0 : times.length,
              rejected: offShift ? times.length : 0,
              refused: offShift ? { off_shift: times.length } : {},
              serverTime: Date.now(),
            } } }
          },
        }
      },
    }
    const timers: Array<() => void> = []
    const realSetInterval = globalThis.setInterval
    globalThis.setInterval = ((callback: () => void) => {
      timers.push(callback)
      return 1
    }) as unknown as typeof setInterval
    let dispose = () => {}
    try {
      dispose = runNativeCourierLocation(host, api)
    }
    finally {
      globalThis.setInterval = realSetInterval
    }
    try {
      background()
      fixes.push({ latitude: 34.07, longitude: -118.42, timestamp: Date.now() })
      timers[0]!()
      await Bun.sleep(20)
      expect(sent).toHaveLength(1)

      // In the background the timer uploads at most every BACKGROUND_UPLOAD_INTERVAL_MS.
      fixes.push({ latitude: 34.071, longitude: -118.42, timestamp: Date.now() + 1 })
      timers[0]!()
      await Bun.sleep(20)
      expect(sent).toHaveLength(1)
      expect(BACKGROUND_UPLOAD_INTERVAL_MS).toBeLessThan(120_000)

      offShift = true
      await (async () => {
        const realNow = Date.now
        Date.now = () => realNow() + BACKGROUND_UPLOAD_INTERVAL_MS
        try {
          timers[0]!()
          await Bun.sleep(20)
        }
        finally {
          Date.now = realNow
        }
      })()
      expect(sent).toHaveLength(2)
      expect(calls.at(-1)![0]).toBe('stopRecording')
    }
    finally {
      dispose()
    }
  })
})

describe('courier clock contract', () => {
  test('re-stamps only the fixes refused as clock_ahead, and advances the cursor after they settle', async () => {
    const realNow = Date.now()
    const ahead = 5 * 60_000
    const fixes = [0, 1, 2].map(step => ({ latitude: 34, longitude: -118, timestamp: realNow + ahead - 60_000 + step * 30_000 }))
    const clock = createCourierClock(() => realNow + ahead)
    const sent: number[][] = []
    const checkpoints: number[] = []
    const outcome = await uploadCourierRecording(fixes, 0, clock, async (positions) => {
      const times = positions.map(position => position.recordedAt)
      sent.push(times)
      const refused = times.filter(time => time > realNow + MAX_CLOCK_AHEAD_MS).length
      return { accepted: times.length - refused, rejected: refused, refused: refused ? { clock_ahead: refused } : {}, serverTime: realNow }
    }, cursor => void checkpoints.push(cursor))

    expect(outcome).toBe('done')
    expect(sent).toHaveLength(2)
    // Every fix was stamped five minutes ahead, refused, and sent again on the server's clock.
    expect(sent[0]).toEqual(fixes.map(fix => fix.timestamp))
    expect(sent[1]).toEqual(fixes.filter((_fix, index) => sent[0]![index]! > realNow + MAX_CLOCK_AHEAD_MS).map(fix => fix.timestamp - ahead))
    expect(checkpoints).toEqual([fixes.at(-1)!.timestamp])
  })

  test('a failed or unexplained receipt keeps the cursor, and round-trip noise is not a clock error', async () => {
    const clock = createCourierClock(() => 1_000_000)
    clock.observe(1_000_500)
    expect(clock.offset()).toBe(0)
    clock.observe(1_010_000)
    expect(clock.offset()).toBe(10_000)
    clock.observe(undefined)
    expect(clock.offset()).toBe(10_000)

    const checkpoints: number[] = []
    const fixes = [{ latitude: 34, longitude: -118, timestamp: 5 }]
    expect(await uploadCourierRecording(fixes, 0, createCourierClock(), async () => null, cursor => void checkpoints.push(cursor))).toBe('failed')
    expect(await uploadCourierRecording(fixes, 0, createCourierClock(), async () => ({ accepted: 0, rejected: 0 }), cursor => void checkpoints.push(cursor))).toBe('failed')
    expect(checkpoints).toEqual([])
  })
})
