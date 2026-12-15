import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import {
  encodeGroupResumeTrace,
  GROUP_RESUME_TRACE_HEADER,
  parseGroupResumeTrace,
  summarizeGroupResumeStages,
} from '../../resources/lib/native-group-resume'

describe('iOS foreground group resume timing trace (#289)', () => {
  test('encodes, strictly parses, and summarizes foreground-to-relay stage deltas without retaining codes, tokens, or URLs', () => {
    const encoded = encodeGroupResumeTrace({
      trigger: 'lifecycle',
      activeFocused: true,
      activeState: 'active',
      activeGroupLive: true,
      skipReason: 'none',
      foregroundAt: 1797258100400,
      refreshAt: 1797258100403,
      dispatchAt: 1797258100409,
    })
    expect(encoded).toBe('t=lifecycle;f=1;s=active;g=1;k=none;fa=1797258100400;ra=1797258100403;da=1797258100409')
    const parsed = parseGroupResumeTrace(encoded)
    expect(parsed).toEqual({
      trigger: 'lifecycle',
      activeFocused: true,
      activeState: 'active',
      activeGroupLive: true,
      skipReason: 'none',
      foregroundAt: 1797258100400,
      refreshAt: 1797258100403,
      dispatchAt: 1797258100409,
    })

    expect(summarizeGroupResumeStages(1797258100000, 1797258100425, parsed)).toEqual({
      trigger: 'lifecycle',
      activeFocused: true,
      activeState: 'active',
      activeGroupLive: true,
      skipReason: 'none',
      foregroundNotifyMs: 400,
      focusToRefreshMs: 3,
      refreshToDispatchMs: 6,
      dispatchToRelayMs: 16,
    })

    // Rejects malformed values, extra keys/secrets, URLs, or tokens.
    expect(parseGroupResumeTrace('')).toBeNull()
    expect(parseGroupResumeTrace('t=lifecycle;f=1;s=active;g=1;k=none;fa=1;ra=2;da=3;code=secretgroupcode')).toBeNull()
    expect(parseGroupResumeTrace('t=https://tipami.org/places/x?group=abc;f=1;s=active;g=1;k=none;fa=1;ra=2;da=3')).toBeNull()
    expect(parseGroupResumeTrace('t=lifecycle;f=1;s=active;g=1;k=bad-reason;fa=1;ra=2;da=3')).toBeNull()
    expect(parseGroupResumeTrace('t=lifecycle;f=1;s=active;g=1;k=none;fa=-5;ra=2;da=3')).toBeNull()
    expect(parseGroupResumeTrace('x'.repeat(201))).toBeNull()
  })

  test('dispatches immediate traced refresh on foreground, blocks background polling, rejects stale reads, and recovers on focus without waiting for menu reload', async () => {
    const origin = 'https://tipami.example.invalid'
    const sessionKey = `tipami.session:${origin}`
    const slug = 'zur-schwebenden-laterne'
    const code = 'groupresumefixture000001'
    const compiled = await compileNativeBundle({
      screens: { Place: join(process.cwd(), 'resources/native/Place.stx') },
      initialScreen: 'Place',
      root: process.cwd(),
      minify: true,
    })

    const menu = {
      data: {
        business: { id: 1, slug, name: 'Zur Schwebenden Laterne', currency: 'eur', market: 'wuppertal', isPartner: true, offersPickup: true, offersDelivery: true, offersDineIn: false, ordersPaused: false },
        sections: [{ id: 1, name: 'Mains', items: [{ id: 10, name: 'Reibekuchen', priceCents: 780, availableAtMenuTime: true, modifierGroups: [] }] }],
      },
    }
    const detail = {
      data: {
        business: { id: 1, slug, name: 'Zur Schwebenden Laterne', is_partner: 1 },
        currency: 'eur',
        ordersPaused: false,
      },
    }
    const groupView = (guestQuantity: number) => ({
      data: {
        code,
        status: 'open',
        hostName: 'Resume Host',
        isHost: true,
        split: false,
        splitAvailable: true,
        myName: 'Resume Host',
        business: { slug, name: 'Zur Schwebenden Laterne', currency: 'eur' },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        members: [
          { name: 'Resume Host', mine: true, host: true, subtotalCents: 0, lines: [] },
          ...(guestQuantity > 0
            ? [{
                name: 'Background Guest',
                mine: false,
                host: false,
                subtotalCents: guestQuantity * 780,
                lines: [{ id: 2, productId: 10, name: 'Reibekuchen', quantity: guestQuantity, modifierIds: [], labels: [], notes: '', unitCents: 780, lineCents: guestQuantity * 780 }],
              }]
            : []),
        ],
        memberCount: guestQuantity > 0 ? 2 : 1,
        lineCount: guestQuantity > 0 ? 1 : 0,
        subtotalCents: guestQuantity * 780,
        trackingToken: null,
      },
    })

    const timers = new Map<number, () => void>()
    let nextTimer = -1
    const groupReads: Array<{ traceHeader: string | null }> = []
    let heldPreBackground: ReturnType<typeof Promise.withResolvers<any>> | undefined
    let slowCatalogReload: ReturnType<typeof Promise.withResolvers<any>> | undefined
    let holdNextGroupRead = false
    let guestQuantity = 0

    const screen = mountNativeScreen(compiled.code, 'Place', {
      appURL: origin,
      apiBase: origin,
      routeURL: `tipami://places/${slug}?group=${code}`,
      params: { slug, group: code },
      secureStorage: {
        [sessionKey]: 'token:resume-host',
        'tipami.visitor': 'resumehostvisitor0000001',
      },
      globals: {
        setTimeout(callback: () => void, delay: number) {
          if (delay === 5_000) {
            const id = nextTimer--
            timers.set(id, () => { timers.delete(id); callback() })
            return id
          }
          return setTimeout(callback, delay)
        },
        clearTimeout(id: number) {
          if (typeof id === 'number' && id < 0)
            timers.delete(id)
          else
            clearTimeout(id)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      async api(path, request) {
        if (path.endsWith('/menu'))
          return slowCatalogReload ? slowCatalogReload.promise.then(() => menu) : menu
        if (path === `/api/businesses/${slug}`)
          return slowCatalogReload ? slowCatalogReload.promise.then(() => detail) : detail
        if (path.startsWith(`/api/groups/${code}?`)) {
          const headers = new Headers(request.headers as Record<string, string> | undefined)
          const traceHeader = headers.get(GROUP_RESUME_TRACE_HEADER)
          groupReads.push({ traceHeader })
          if (holdNextGroupRead) {
            holdNextGroupRead = false
            heldPreBackground = Promise.withResolvers()
            return heldPreBackground.promise
          }
          return groupView(guestQuantity)
        }
        return { data: [] }
      },
    })

    try {
      await screen.waitFor(() => screen.texts().includes('Adding as Resume Host'), 'host opens the group order')
      expect(groupReads).toHaveLength(1)
      expect(groupReads[0]!.traceHeader).toBeNull()

      // Hold a poll read right before backgrounding, then go to background.
      holdNextGroupRead = true
      const [pollId, runPoll] = [...timers.entries()][0]!
      expect(pollId).toBeLessThan(0)
      runPoll()
      await screen.waitFor(() => Boolean(heldPreBackground), 'pre-background poll read is in flight')
      screen.background()
      expect(timers.size).toBe(0) // Background cancels scheduled polling.

      // Guest adds 2 portions while host is backgrounded; zero reads happen in background.
      guestQuantity = 2
      const readsWhileBackground = groupReads.length
      await screen.settle()
      expect(groupReads.length).toBe(readsWhileBackground)

      // Host resumes -> immediate traced refresh fires via lifecycle!
      screen.resume()
      await screen.waitFor(() => groupReads.length === readsWhileBackground + 1, 'foreground triggers an immediate refresh')
      const resumeHeader = groupReads.at(-1)!.traceHeader
      expect(resumeHeader).toBeTruthy()
      expect(resumeHeader).not.toContain(code)
      expect(resumeHeader).not.toContain('resume-host')
      expect(resumeHeader).not.toContain('resumehostvisitor')
      expect(resumeHeader).not.toContain(origin)
      const parsedLifecycle = parseGroupResumeTrace(resumeHeader)
      expect(parsedLifecycle).toMatchObject({
        trigger: 'lifecycle',
        activeFocused: true,
        activeState: 'active',
        activeGroupLive: true,
        skipReason: 'none',
      })
      expect(parsedLifecycle!.refreshAt).toBeGreaterThanOrEqual(parsedLifecycle!.foregroundAt)
      expect(parsedLifecycle!.dispatchAt).toBeGreaterThanOrEqual(parsedLifecycle!.refreshAt)

      await screen.waitFor(() => screen.texts().includes('2 × Reibekuchen'), 'fresh foreground read updates the host basket')

      // Stale pre-background response arrives late -> rejected, basket stays at 2 portions.
      heldPreBackground!.resolve(groupView(0))
      await screen.settle()
      expect(screen.texts()).toContain('2 × Reibekuchen')

      // Subsequent 5s poll does NOT carry a stale resume trace header.
      const [, nextPoll] = [...timers.entries()][0]!
      nextPoll()
      await screen.waitFor(() => groupReads.length === readsWhileBackground + 2, 'subsequent poll completes')
      expect(groupReads.at(-1)!.traceHeader).toBeNull()

      // Focus-delayed foreground case: lifecycle becomes active while blurred, then focus arrives
      // while /businesses and /menu are still stalled -> appear dispatches group refresh immediately!
      screen.background()
      screen.disappear()
      guestQuantity = 3
      const beforeBlurResume = groupReads.length
      screen.resume()
      await screen.settle()
      // Skipped while unfocused; no background/unfocused read dispatched.
      expect(groupReads.length).toBe(beforeBlurResume)

      slowCatalogReload = Promise.withResolvers()
      screen.appear()
      await screen.waitFor(() => groupReads.length === beforeBlurResume + 1, 'onAppear dispatches group refresh without waiting for catalog reload')
      const appearTrace = parseGroupResumeTrace(groupReads.at(-1)!.traceHeader)
      expect(appearTrace).toMatchObject({
        trigger: 'appear',
        activeFocused: false,
        activeGroupLive: true,
        skipReason: 'not-focused',
      })
      await screen.waitFor(() => screen.texts().includes('3 × Reibekuchen'), 'focus-delayed refresh updates the basket before menu reload finishes')
      slowCatalogReload.resolve(undefined)
    }
    finally {
      heldPreBackground?.resolve(groupView(0))
      slowCatalogReload?.resolve(undefined)
      screen.unmount()
    }
  }, 45_000)
})
