import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '../support/native-screen'
import { status as nativeStatus } from '@stacksjs/stx/native/testing'
import { translateFor } from '../../app/Actions/Locale/translate'
import {
  classifyNativeSendError,
  COURIER_STOP_TRACE_HEADER,
  encodeCourierStopTrace,
  parseCourierStopTrace,
} from '../../resources/lib/native-courier-stop'

describe('iOS courier stop pre-relay trace (#206)', () => {
  test('encodes, strictly parses, and classifies pre-relay failures without retaining PINs, tokens, or error messages', () => {
    const encoded = encodeCourierStopTrace({
      stopId: 776,
      action: 'complete',
      stage: 'transport',
      reason: 'transport_error',
      pinRequired: true,
      status: 0,
      elapsedMs: 14,
    })
    expect(encoded).toBe('id=776;a=complete;st=transport;r=transport_error;p=1;c=0;ms=14')
    expect(parseCourierStopTrace(encoded)).toEqual({
      stopId: 776,
      action: 'complete',
      stage: 'transport',
      reason: 'transport_error',
      pinRequired: true,
      status: 0,
      elapsedMs: 14,
    })

    expect(classifyNativeSendError(Object.assign(new Error('Your session changed. secret=0428'), { code: 'SESSION_CHANGED' }))).toEqual({
      stage: 'session',
      reason: 'session_changed',
    })
    expect(classifyNativeSendError(Object.assign(new Error('Keychain error'), { code: 'SECURE_SESSION_UNAVAILABLE' }))).toEqual({
      stage: 'session',
      reason: 'storage_error',
    })
    expect(classifyNativeSendError(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))).toEqual({
      stage: 'timeout',
      reason: 'timeout',
    })
    expect(classifyNativeSendError(new TypeError('Load failed token=secret-bearer pin=0428'))).toEqual({
      stage: 'transport',
      reason: 'transport_error',
    })

    // Rejects malformed headers, extra keys, raw PINs, and invalid statuses.
    expect(parseCourierStopTrace('')).toBeNull()
    expect(parseCourierStopTrace('id=776;a=complete;st=transport;r=transport_error;p=1;c=0;ms=14;pin=0428')).toBeNull()
    expect(parseCourierStopTrace('id=776;a=complete;st=transport;r=bad_reason;p=1;c=0;ms=14')).toBeNull()
    expect(parseCourierStopTrace('id=776;a=complete;st=http;r=http_error;p=0;c=42;ms=14')).toBeNull()
    expect(parseCourierStopTrace('x'.repeat(201))).toBeNull()
  })

  test('traces pre-relay transport and secure-storage failures on Courier stop mutations without leaking PINs', async () => {
    const origin = 'https://tipami.example.invalid'
    const sessionKey = `tipami.session:${origin}`
    const fixturePin = '0428'
    const compiled = await compileNativeBundle({
      screens: { Courier: join(process.cwd(), 'resources/native/Courier.stx') },
      initialScreen: 'Courier',
      root: process.cwd(),
      minify: true,
    })

    let stopType: 'pickup' | 'dropoff' = 'dropoff'
    let stopStatus: 'pending' | 'in_progress' = 'in_progress'
    let stopId = 776
    let dropoffPinRequired = true
    let failStopTransport = true
    let failSecureReadOnce = false
    let tickConsole: (() => void) | undefined
    const pollHandle = -1 as unknown as ReturnType<typeof setTimeout>
    const consoleTraceHeaders: Array<string | null> = []
    const stopPostAttempts: string[] = []
    const warnings: string[] = []

    const consolePayload = () => ({
      data: {
        courier: { id: 3, name: 'Rosa Delgado', status: 'busy' },
        current: {
          stopId,
          type: stopType,
          status: stopStatus,
          businessName: 'Nonna Pia',
          recipientName: 'Customer',
          address: '1453 6th St, Santa Monica, 90401',
          latitude: 34.0195,
          longitude: -118.4912,
          dropoffPinRequired,
          dropoffInstructions: 'Hand it to me',
        },
        remaining: [],
        offer: null,
        earnings: { deliveries: 48, amounts: [] },
      },
    })

    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(arg => String(arg)).join(' '))
    }

    const screen = mountNativeScreen(compiled.code, 'Courier', {
      appURL: origin,
      apiBase: origin,
      platform: 'ios',
      sessionTokenKey: sessionKey,
      globals: {
        setTimeout(callback: () => void, delay: number) {
          if (delay !== 5_000)
            return setTimeout(callback, delay)
          tickConsole = () => {
            tickConsole = undefined
            callback()
          }
          return pollHandle
        },
        clearTimeout(handle: ReturnType<typeof setTimeout> | number) {
          if (handle === pollHandle)
            tickConsole = undefined
          else
            clearTimeout(handle)
        },
      },
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get') {
          if (String(args[0]) === sessionKey) {
            if (failSecureReadOnce) {
              failSecureReadOnce = false
              throw new Error('Transient keychain read failure')
            }
            return 'fixture:courier-token'
          }
          return 'existingguestfixture'
        }
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
      },
      async api(path, init) {
        if (path === '/api/me')
          return nativeStatus(200, { data: { user: { id: 3 }, courier: { id: 3 } } })
        if (path === '/api/courier/3/console') {
          const headers = new Headers(init.headers)
          consoleTraceHeaders.push(headers.get(COURIER_STOP_TRACE_HEADER))
          return nativeStatus(200, consolePayload())
        }
        if (path === '/api/courier/3/offer-notifications')
          return nativeStatus(200, { data: { configured: false } })
        if (path === '/api/courier/3/connect')
          return nativeStatus(200, { data: { state: 'ready', transfers: [] } })
        if (path.startsWith('/api/courier/stops/')) {
          stopPostAttempts.push(path)
          if (failStopTransport)
            throw new TypeError(`Load failed while submitting ${fixturePin}`)
          return nativeStatus(200, { data: { id: stopId } })
        }
        return nativeStatus(404, {})
      },
    })

    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-courier-pin')), 'handover PIN input visible')
      await screen.settle()
      screen.type(screen.byTestID('native-courier-pin')!, fixturePin)
      await screen.waitFor(() => screen.byTestID('native-courier-advance')?.props.disabled === false, 'advance button enabled after PIN entry')

      // 1. Pre-relay transport failure during PIN handoff.
      const stopRetryCopy = translateFor('courier.stop_retry', 'en')
      screen.press(screen.byTestID('native-courier-advance')!)
      await screen.waitFor(
        () => screen.texts().includes(stopRetryCopy),
        'stop retry error displayed after pre-relay transport throw',
      )
      expect(screen.byTestID('native-courier-advance')?.props.disabled).toBe(true)
      expect(stopPostAttempts).toEqual(['/api/courier/stops/776/complete'])

      // The next console poll reports the classified pre-relay trace and never contains the PIN.
      expect(tickConsole).toBeDefined()
      tickConsole?.()
      await screen.waitFor(() => consoleTraceHeaders.some(header => header !== null), 'trace attached to next console poll')
      const transportHeader = consoleTraceHeaders.find(header => header !== null)!
      expect(transportHeader).not.toContain(fixturePin)
      expect(parseCourierStopTrace(transportHeader)).toMatchObject({
        stopId: 776,
        action: 'complete',
        stage: 'transport',
        reason: 'transport_error',
        pinRequired: true,
        status: 0,
      })

      // Subsequent poll clears the delivered trace.
      const readsBeforeClearCheck = consoleTraceHeaders.length
      tickConsole?.()
      await screen.waitFor(() => consoleTraceHeaders.length > readsBeforeClearCheck, 'second console poll')
      expect(consoleTraceHeaders.at(-1)).toBeNull()

      // 2. Pre-relay secure-storage failure on pickup start never reaches fetch.
      stopType = 'pickup'
      stopStatus = 'pending'
      stopId = 775
      dropoffPinRequired = false
      failStopTransport = false
      const readsBeforePickup = consoleTraceHeaders.length
      tickConsole?.()
      await screen.waitFor(() => consoleTraceHeaders.length > readsBeforePickup && !screen.byTestID('native-courier-pin'), 'switched to pickup stop')

      stopPostAttempts.length = 0
      failSecureReadOnce = true
      screen.press(screen.byTestID('native-courier-advance')!)
      await screen.waitFor(
        () => warnings.some(line => line.includes('st=session;r=storage_error')),
        'storage error trace recorded after secure storage failure',
      )
      await screen.settle()
      expect(screen.texts()).toContain(stopRetryCopy)
      expect(stopPostAttempts).toEqual([])

      const readsBeforeStorageTrace = consoleTraceHeaders.length
      tickConsole?.()
      await screen.waitFor(() => consoleTraceHeaders.length > readsBeforeStorageTrace, 'console poll after storage error')
      expect(parseCourierStopTrace(consoleTraceHeaders.at(-1))).toMatchObject({
        stopId: 775,
        action: 'start',
        stage: 'session',
        reason: 'storage_error',
        pinRequired: false,
        status: 0,
      })

      // Warnings never include the handover PIN or bearer token.
      expect(warnings.join(' ')).not.toContain(fixturePin)
      expect(warnings.join(' ')).not.toContain('fixture:courier-token')
    }
    finally {
      console.warn = originalWarn
      screen.unmount()
    }
  }, 20_000)
})
