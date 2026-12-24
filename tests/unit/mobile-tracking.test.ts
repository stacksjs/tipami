import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { MAX_ADDED_LINES } from '../../app/Actions/Order/adjustment-limits'
import { isNativeVisible, mountNativeScreen } from '../support/native-screen'
import { status } from '@stacksjs/stx/native/testing'
import de from '../../locales/de.yml'
import { expectReadableAction } from '../support/native-contrast'

test('the native language preference drives policies, orders, and tracking announcements', async () => {
  const origin = 'https://tipami.example.invalid'
  const compiled = await compileNativeBundle({
    screens: {
      Account: join(process.cwd(), 'resources/native/Account.stx'),
      Orders: join(process.cwd(), 'resources/native/Orders.stx'),
      Track: join(process.cwd(), 'resources/native/Track.stx'),
    },
    initialScreen: 'Account',
    root: process.cwd(),
    minify: true,
  })
  const opened: unknown[] = []
  const account = mountNativeScreen(compiled.code, 'Account', {
    appURL: origin,
    viewportWidth: 320,
    globals: { navigator: { languages: ['fr-CA', 'nl-NL'], language: 'fr-CA' } },
    capabilities: ['browser'],
    api: () => ({ data: null }),
    native(module, method, args) {
      if (module === 'Browser' && method === 'open') {
        opened.push(args[0])
        return { cancelled: true }
      }
    },
  })
  try {
    await account.waitFor(() => account.texts().includes('Gebruiksvoorwaarden'), 'Dutch from the device preference')
    account.press(account.byTestID('native-account-terms')!)
    await account.waitFor(() => opened.length === 1, 'Terms opened in the browser')
    account.press(account.byTestID('native-language-de')!)
    await account.waitFor(() => account.texts().includes('Datenschutzerklärung'), 'German after selecting it in Account')
    account.press(account.byTestID('native-account-privacy')!)
    await account.waitFor(() => opened.length === 2, 'Privacy policy opened in the browser')
    expect(opened).toEqual([`${origin}/nl/terms`, `${origin}/de/privacy`])
    const saved = mountNativeScreen(compiled.code, 'Account', { appURL: origin, snapshots: account.snapshots })
    try {
      await saved.waitFor(() => saved.texts().includes('Datenschutzerklärung'), 'German on relaunch')
    }
    finally {
      saved.unmount()
    }
    const history = mountNativeScreen(compiled.code, 'Orders', {
      appURL: origin,
      apiBase: origin,
      viewportWidth: 320,
      snapshots: account.snapshots,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'mobilelanguagefixture'
      },
      api(path, init) {
        expect(path).toBe('/api/orders/mine')
        expect(init.headers?.['Accept-Language']).toBe('de')
        const restaurant = { businessName: 'Example Kitchen', totalCents: 2399, currency: 'eur', timeZone: 'Europe/Berlin' }
        return { data: [
          { ...restaurant, id: 4, status: 'PENDING', orderType: 'DELIVERY', scheduledFor: '2026-12-01T16:00:00Z' },
          { ...restaurant, id: 3, status: 'SHIPPED', orderType: 'PICKUP', scheduledFor: '2026-12-01T16:15:00Z' },
          { ...restaurant, id: 2, status: 'DELIVERED', orderType: 'TAKEOUT' },
          { ...restaurant, id: 1, status: 'DELIVERED', orderType: 'DINE_IN', placedAt: '2026-07-15 22:30:00' },
        ] }
      },
    })
    try {
      await history.waitFor(() => history.texts().includes('23,99\u00A0€'), 'German market price formatting')
      expect(history.texts()).toContain('Laufende Bestellungen')
      expect(history.texts()).toContain('Bereit zur Abholung')
      expect(history.texts()).toContain('Abholung')
      expect(history.texts()).toEqual(expect.arrayContaining([
        expect.stringMatching(/^Lieferung · Geplante Übergabe an den Kurier .*17:00/),
        expect.stringMatching(/^Abholung geplant für .*17:15/),
      ]))
      expect(history.texts()).toContain('Vor Ort · 16.07.2026')
      history.keepSnapshot('tipami-language', 'nl')
      await history.waitFor(() => history.texts().includes('Lopende bestellingen'), 'the mounted Orders tab updates to Dutch')
      expect(history.texts()).toContain('Example Kitchen')
      expect(history.texts()).toContain('Afhalen')
      expect(history.texts()).toEqual(expect.arrayContaining([
        expect.stringMatching(/^Bezorgen · Geplande overdracht aan de koerier .*17:00/),
        expect.stringMatching(/^Afhalen gepland op .*17:15/),
      ]))
      expect(history.mutationErrors).toEqual([])
    }
    finally {
      history.unmount()
    }
    const announced: string[] = []
    let orderStatus = 'PENDING'
    const tracking = mountNativeScreen(compiled.code, 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: 'a-test-order' },
      snapshots: history.snapshots,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'mobilelanguagefixture'
      },
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      api: () => ({ data: { status: orderStatus, orderType: 'DELIVERY' } }),
    })
    try {
      await tracking.waitFor(() => tracking.texts().includes('Bestelling ontvangen'), 'Dutch buyer tracking')
      orderStatus = 'DELIVERED'
      tracking.press(tracking.byTestID('native-track-scroll')!, 'onRefresh')
      await tracking.waitFor(() => announced.length === 1, 'a tracking change is announced in Dutch')
      expect(announced).toEqual(['Bezorgd'])
    }
    finally {
      tracking.unmount()
    }
    expect(account.mutationErrors).toEqual([])
  }
  finally {
    account.unmount()
  }
}, 90_000)

describe('live native order tracking', () => {
  const origin = 'https://tipami.example.invalid'
  const firstCode = '111111111111111111111111'
  const nextCode = '222222222222222222222222'
  const eventsPath = '/api/orders/tracking/events'
  const changed = 'data: {"channel":"private-order.1.tracking","event":"order:changed"}\n\n'
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  async function trackingScreen() {
    bundle ??= compileNativeBundle({
      screens: { Track: join(process.cwd(), 'resources/native/Track.stx') },
      initialScreen: 'Track',
      root: process.cwd(),
      minify: true,
    })
    return (await bundle).code
  }

  test('refreshes after private order events and reconnects only while tracking is visible', async () => {
    let orderStatus = 'PENDING'
    const announced: string[] = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api: path => path.startsWith('/api/orders/track/')
        ? { data: {
            status: orderStatus,
            orderType: 'DELIVERY',
            business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen' },
            delivery: { editable: false },
            handoff: { mine: true },
            items: [{ name: 'Pizza', quantity: 3, modifiers: ['2× Olives', 'Peppers'] }],
            dropoffPinCode: orderStatus === 'OUT_FOR_DELIVERY' ? '0428' : undefined,
          } }
        : { data: [] },
    })
    const snapshotPath = `GET /api/orders/track/${firstCode}`
    const snapshotCount = () => screen.requests.filter(request => request === snapshotPath).length
    try {
      await screen.waitFor(() => screen.texts().includes('Order received'), 'an initial authorized snapshot loads')
      await screen.waitFor(() => screen.streams.some(stream => stream.open), 'native tracking opens the private order stream')
      await screen.settle()
      const current = screen.streams[0]!
      expect(current.path).toBe(eventsPath)
      expect(screen.headers.find(headers => headers['x-tracking-code'])).toMatchObject({ 'x-tracking-code': firstCode, Accept: 'text/event-stream' })

      const before = snapshotCount()
      current.write('data: {"channel":"private-order.1.tracking","event":"ignored"}\n\n')
      await screen.settle()
      expect(snapshotCount()).toBe(before)
      orderStatus = 'PROCESSING'
      current.write(changed)
      await screen.waitFor(() => screen.texts().includes('Being prepared'), 'an order event refreshes the visible status')

      orderStatus = 'OUT_FOR_DELIVERY'
      current.end()
      await screen.waitFor(() => screen.streams.length === 2 && screen.texts().includes('On the way'), 'reconnect reads through a missed change')
      expect(screen.texts()).toContain('0428')
      expect(screen.texts()).toContain('2× Olives, Peppers')
      screen.background()
      await screen.waitFor(() => !screen.streams.some(stream => stream.open), 'backgrounding tracking closes its stream')
      expect(screen.texts()).not.toContain('0428')
      expect(screen.texts()).not.toContain('2× Olives, Peppers')
      screen.resume()
      await screen.waitFor(() => screen.streams.length === 3 && screen.streams[2]!.open, 'foregrounding tracking reconnects once')

      expect(screen.texts()).toContain('2× Olives, Peppers')
      screen.disappear()
      await screen.waitFor(() => !screen.streams.some(stream => stream.open), 'leaving tracking closes its stream')
      screen.appear()
      await screen.waitFor(() => screen.streams.length === 4 && screen.streams[3]!.open, 'reopening tracking reconnects once')
      orderStatus = 'DELIVERED'
      screen.streams[3]!.write(changed)
      await screen.waitFor(() => screen.texts().includes('Delivered') && !screen.streams.some(stream => stream.open), 'delivery ends the subscription')
      expect(screen.texts()).not.toContain('0428')
      expect(screen.byTestID('native-track-quick-add')).toBeUndefined()
      expect(announced).toEqual(['Being prepared', 'On the way', 'Delivered'])
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a buyer calls or writes to the courier carrying their order', async () => {
    const opened: string[] = []
    const sent: unknown[] = []
    let lines = [{ id: 1, mine: false, body: 'I am two streets away.', at: '2026-12-03T10:00:00Z' }]
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      craft: { crypto: { randomUUID: async () => crypto.randomUUID() }, linking: { async openURL(url: string) { opened.push(url) } } },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'thread-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/messages')) {
          if (request?.method === 'POST') {
            sent.push(JSON.parse(String(request.body)))
            lines = [...lines, { id: 2, mine: true, body: 'The gate is open', at: '2026-12-03T10:01:00Z' }]
          }
          return { data: { open: true, messages: lines } }
        }
        return { data: {
          status: 'OUT_FOR_DELIVERY', orderType: 'DELIVERY', business: { name: 'Fixture Kitchen' },
          courier: { name: 'Rosa' },
          handoff: { mine: true, messaging: true, unread: 1, courier: { name: 'Rosa', phone: '+1 (555) 010-0200' } },
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Send a message · 1 new'), 'the unread line shows on the courier card')
      screen.press(screen.byTestID('native-track-call')!)
      await screen.settle()
      expect(opened).toEqual(['tel:+15550100200'])
      screen.press(screen.byTestID('native-track-message')!)
      await screen.waitFor(() => screen.texts().includes('I am two streets away.'), 'the thread loads when it opens')
      screen.press(screen.ofType('Pressable').find(node => node.children.some(child => typeof child !== 'string' && child.children.includes('The gate is open')))!)
      await screen.waitFor(() => sent.length === 1, 'a quick reply is sent')
      expect(sent[0]).toEqual({ body: 'The gate is open', key: expect.stringMatching(/^[a-f0-9-]{36}$/) })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a line whose answer is lost is sent again under the same key', async () => {
    const sent: Array<{ body: string, key: string }> = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      craft: { crypto: { randomUUID: async () => crypto.randomUUID() } },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'thread-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      api(path, request) {
        if (path.endsWith('/messages')) {
          if (request?.method === 'POST') {
            sent.push(JSON.parse(String(request.body)))
            if (sent.length === 1)
              throw new TypeError('The network connection was lost.')
          }
          return { data: { open: true, messages: [] } }
        }
        return { data: {
          status: 'OUT_FOR_DELIVERY', orderType: 'DELIVERY', courier: { name: 'Rosa' },
          handoff: { mine: true, messaging: true, unread: 0, courier: { name: 'Rosa', phone: '' } },
        } }
      },
    })
    try {
      await screen.waitFor(() => isNativeVisible(screen, 'native-track-message'), 'the courier card')
      screen.press(screen.byTestID('native-track-message')!)
      await screen.waitFor(() => isNativeVisible(screen, 'native-track-draft'), 'the open chat')
      const write = (text: string) => screen.type(screen.byTestID('native-track-draft')!, text)
      write('Ring twice')
      screen.press(screen.byTestID('native-track-send')!)
      await screen.waitFor(() => screen.texts().includes('That did not send. Try again.'), 'the lost answer')
      screen.press(screen.byTestID('native-track-send')!)
      await screen.waitFor(() => sent.length === 2, 'the second attempt')
      expect(sent[1]).toEqual(sent[0]!)

      await screen.settle()
      write('Ring twice')
      screen.press(screen.byTestID('native-track-send')!)
      await screen.waitFor(() => sent.length === 3, 'the same words as a new line')
      expect(sent[2]!.key).not.toBe(sent[0]!.key)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('an order left on screen by a failed refresh says how old it is', async () => {
    let online = true
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api: () => online
        ? { data: { status: 'PROCESSING', orderType: 'PICKUP', handoff: { mine: false } } }
        : status(503, {}),
    })
    const stale = () => isNativeVisible(screen, 'native-track-stale')
    try {
      await screen.waitFor(() => screen.texts().includes('Being prepared'), 'the order')
      expect(stale()).toBe(false)
      online = false
      screen.background()
      screen.resume()
      await screen.waitFor(stale, 'the age of the order after a refresh nobody asked for')
      expect(screen.texts().some(text => /^Last updated at \d/.test(text))).toBe(true)
      expect(screen.texts()).toContain('Being prepared')
      online = true
      screen.press(screen.byTestID('native-track-scroll')!, 'onRefresh')
      await screen.waitFor(() => !stale(), 'a fresh read clears it')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a buyer reports a missing item from tracking and sees the outcome', async () => {
    const reports: any[] = []
    let filed: any[] = []
    let supportReads = 0
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'issue-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/issues')) {
          if (request?.method === 'POST') {
            reports.push(JSON.parse(String(request.body)))
            const issue = { id: 7, category: 'missing_item', status: 'credit_issued', approvedCents: 450, refundConfirmed: false }
            filed = [issue]
            return { data: issue }
          }
          if (++supportReads === 1)
            return status(503, {})
          return { data: filed, canReport: true, reportableItems: [{ id: 31, name: 'Tacos', quantity: 2 }, { id: 32, name: 'Agua fresca', quantity: 1 }], reorderOrderId: null }
        }
        return { data: {
          status: 'DELIVERED', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' }, handoff: { mine: true },
          items: [{ name: 'Tacos', quantity: 2 }, { name: 'Agua fresca', quantity: 1 }], totalCents: 1800,
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Delivered') && screen.byTestID('native-track-support-retry') !== undefined, 'the completed receipt offers a support retry')
      expect(screen.texts()).toContain('We couldn’t load order support. Please try again.')
      expect(screen.byTestID('native-track-report')).toBeUndefined()
      expectReadableAction(screen.all(), screen.byTestID('native-track-support-retry')!, 'Try again')
      screen.press(screen.byTestID('native-track-support-retry')!)
      await screen.waitFor(() => screen.byTestID('native-track-report') !== undefined && screen.texts().includes('Report an issue'), 'a delivered order offers a report')
      expect(supportReads).toBe(2)
      expect(screen.byTestID('native-track-support-retry')).toBeUndefined()
      screen.press(screen.byTestID('native-track-report')!)
      await screen.settle()
      const submit = () => screen.byTestID('native-track-issue-submit')!
      expect(submit().props.disabled).toBe(true)
      screen.press(screen.byTestID('native-track-issue-more-31')!)
      screen.press(screen.byTestID('native-track-issue-more-31')!)
      screen.press(screen.byTestID('native-track-issue-more-31')!)
      await screen.waitFor(() => screen.texts().includes('2'), 'the count stops at what was ordered')
      screen.type(screen.byTestID('native-track-issue-details')!, 'Only one taco came')
      await screen.waitFor(() => submit().props.disabled === false, 'an affected item enables the report')
      screen.press(submit())
      await screen.waitFor(() => reports.length === 1, 'the report is filed')
      expect(reports[0]).toEqual({ category: 'missing_item', description: 'Only one taco came', preferCredit: true, affectedItems: [{ orderItemId: 31, quantity: 2 }] })
      await screen.waitFor(() => screen.texts().includes('Missing item · Wallet credit issued · $4.50'), 'the outcome is listed')
      expect(screen.texts()).toContain('We added credit to your Tipami wallet.')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test.each([
    ['wallet_credit', 'Reimbursed as Tipami wallet credit'],
    ['external_transfer', 'Reimbursed separately'],
  ])('a cancelled receipt refreshes a late card refund failure and separates %s from restored wallet funds', async (method, label) => {
    const supportTimerId = -2
    let checkSupport: (() => void) | undefined
    let issueStatus = 'needs_review'
    let supportOutage = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      globals: {
        setTimeout(callback: () => void, delay: number) {
          if (delay !== 60_000)
            return setTimeout(callback, delay)
          checkSupport = () => {
            checkSupport = undefined
            callback()
          }
          return supportTimerId
        },
        clearTimeout(timer: ReturnType<typeof setTimeout> | typeof supportTimerId) {
          if (timer === supportTimerId)
            checkSupport = undefined
          else
            clearTimeout(timer)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api(path) {
        if (path.endsWith('/issues')) {
          if (supportOutage)
            return status(503, {})
          return {
            data: [{
              id: 7, category: 'missing_item', status: issueStatus, approvedCents: issueStatus === 'needs_review' ? 0 : 450, walletRestoredCents: 125,
              refundConfirmed: issueStatus === 'refunded',
              reimbursement: issueStatus === 'refund_reimbursed'
                ? { method, amountCents: 325, currency: 'eur', reimbursedAt: '2026-12-09T12:00:00.000Z' }
                : null,
            }],
            canReport: false,
          }
        }
        return { data: { status: 'CANCELLED', orderType: 'DELIVERY', currency: 'eur', handoff: { mine: true } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Missing item · Report received') && Boolean(checkSupport), 'a manual decision is pending')
      for (const phase of ['refund_review', 'refund_uncertain']) {
        issueStatus = phase
        checkSupport!()
        await screen.waitFor(() => screen.texts().includes('Missing item · Refund under review') && Boolean(checkSupport), phase)
      }
      issueStatus = 'refunded'
      checkSupport!()
      await screen.waitFor(() => screen.texts().includes('Missing item · Refund issued · €4.50') && Boolean(checkSupport), 'the cancelled receipt shows its confirmed refund and schedules a support check')
      supportOutage = true
      checkSupport!()
      await screen.waitFor(() => screen.byTestID('native-track-support-retry') !== undefined && Boolean(checkSupport), 'the refund stays scheduled after a temporary outage')
      expect(screen.texts()).toContain('Missing item · Refund issued · €4.50')
      expect(screen.texts()).toContain('Returned to your wallet · €1.25')
      expect(screen.texts()).toContain('We couldn’t refresh the status. You’re seeing the last saved update.')
      expectReadableAction(screen.all(), screen.byTestID('native-track-support-retry')!, 'Refresh status')

      supportOutage = false
      issueStatus = 'refund_settlement_review'
      screen.press(screen.byTestID('native-track-support-retry')!)
      await screen.waitFor(() => screen.texts().includes('Missing item · Your card refund failed and is under review'), 'the receipt changes to settlement review while open')
      expect(screen.texts()).toContain('Card refund amount · €3.25')
      expect(screen.texts()).toContain('Returned to your wallet · €1.25')
      expect(screen.texts()).not.toContain('Missing item · Refund issued · €4.50')

      issueStatus = 'refund_reimbursed'
      checkSupport!()
      await screen.waitFor(() => screen.texts().includes(`Missing item · ${label}`), 'the receipt shows the verified reimbursement outcome')
      expect(screen.texts()).toContain('Reimbursed amount · €3.25')
      expect(screen.texts()).toContain('Total returned · €4.50')
      expect(screen.texts()).not.toContain(`Missing item · ${label} · €4.50`)
      expect(screen.texts()).toContain('Returned to your wallet · €1.25')
      expect(screen.texts()).not.toContain('Card refund amount · €3.25')
      await screen.waitFor(() => !checkSupport, 'the receipt stops polling once reimbursement is confirmed')

      screen.background()
      await screen.waitFor(() => !checkSupport, 'the background receipt stops polling support')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('tracking keeps every selected portion in the quote and blocks a new line at the limit', async () => {
    const items = Array.from({ length: MAX_ADDED_LINES }, (_, index) => ({
      id: index + 1, name: 'Side ' + index, priceCents: 300, groups: [],
    }))
    const pasta = { id: 90, name: 'Pasta', priceCents: 1000, groups: [{
      id: 9, name: 'Extras', min: 1, max: 2, allowsQuantity: true,
      options: [{ id: 41, name: 'Basil', priceDeltaCents: 100, isDefault: false }],
    }] }
    type Line = { productId: number, quantity: number, modifierIds: number[], notes: string }
    const quotes: Line[][] = []
    const submitted: { lines: Line[], expectedCents: number }[] = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin, apiBase: origin, params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'change-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/issues'))
          return { data: [], canReport: false, reportableItems: [] }
        if (path.endsWith('/menu'))
          return { data: { sections: [{ name: 'Menu', items: [pasta, ...items] }] } }
        if (path.endsWith('/adjustments/quote')) {
          quotes.push(JSON.parse(String(request.body)).lines)
          const amountCents = quotes.at(-1)!.reduce((total, line) =>
            total + line.quantity * (line.productId === pasta.id ? 1000 + 100 * line.modifierIds.length : 300), 0)
          return { data: { kind: 'items', amountCents, pricing: { totalCents: 1800 + amountCents }, currency: 'usd' } }
        }
        if (path.endsWith('/adjustments') && request.method === 'POST') {
          submitted.push(JSON.parse(String(request.body)))
          return { data: { adjustment: { needsPayment: false } } }
        }
        if (path.endsWith('/adjustments'))
          return { data: { paid: false, subtotalCents: 1800, tipCents: 0, currency: 'usd' } }
        return { data: { status: 'PROCESSING', orderType: 'PICKUP', currency: 'usd', business: { name: 'Kitchen', slug: 'kitchen' }, items: [], totalCents: 1800, changes: { items: true } } }
      },
    })
    try {
      const press = (id: string) => screen.press(screen.byTestID(id)!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-items')), 'the order can be changed')
      press('native-track-change-items')
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-more-1')), 'the menu loads')
      expect(screen.byTestID('native-track-change-more-90')).toBeTruthy()
      press('native-track-change-more-90')
      await screen.waitFor(() => Boolean(screen.byTestID('native-option-more-41')), 'required choices are offered')
      expect(screen.byTestID('native-dish-add-cta')?.props.disabled).toBe(true)
      press('native-option-more-41')
      press('native-option-more-41')
      await screen.waitFor(() => screen.texts().includes('$12.00'), 'two extra portions are priced')
      press('native-dish-add-cta')
      await screen.waitFor(() => quotes.length === 1, 'the selected extras reach pricing')
      expect(quotes[0]).toEqual([{ productId: 90, quantity: 1, modifierIds: [41, 41], notes: '' }])
      expect(screen.byTestID('native-track-line-price-1')?.children.join('')).toBe('$12.00')
      press('native-track-variant-90')
      await screen.waitFor(() => Boolean(screen.byTestID('native-option-more-41')), 'another configuration starts fresh')
      press('native-option-more-41')
      await screen.waitFor(() => screen.byTestID('native-dish-add-cta')?.props.disabled === false, 'a single extra satisfies the minimum')
      press('native-dish-add-cta')
      await screen.waitFor(() => quotes.length === 2 && Boolean(screen.byTestID('native-track-remove-line-2')), 'the single portion stays separate')
      expect(quotes[1]![1]!.modifierIds).toEqual([41])
      expect(screen.byTestID('native-track-remove-line-2')?.props.accessibilityLabel).toBe('Remove Pasta · Basil')
      press('native-track-remove-line-2')
      await screen.waitFor(() => quotes.length === 3, 'only the double portion remains')
      expect(quotes[2]).toEqual(quotes[0])
      for (const item of items.slice(0, -1))
        press('native-track-change-more-' + item.id)
      await screen.waitFor(() => quotes.at(-1)?.length === MAX_ADDED_LINES, 'the quote includes all selected dishes')
      expect(screen.byTestID('native-track-change-more-' + MAX_ADDED_LINES)?.props.disabled).toBe(true)
      expect(screen.byTestID('native-track-variant-90')?.props.disabled).toBe(true)
      press('native-track-change-more-90')
      await screen.waitFor(() => quotes.at(-1)?.some(line => line.productId === 90 && line.quantity === 2), 'repeat an existing line at the limit')
      expect(screen.byTestID('native-track-unit-price-90')?.children.join('')).toBe('$12.00')
      expect(screen.byTestID('native-track-line-price-1')?.children.join('')).toBe('$24.00')
      press('native-track-change-less-1')
      await screen.waitFor(() => screen.byTestID('native-track-change-more-' + MAX_ADDED_LINES)?.props.disabled === false, 'another dish fits again')
      await screen.waitFor(() => screen.byTestID('native-track-change-confirm')?.props.disabled === false, 'the reduced quote is ready')
      press('native-track-change-confirm')
      await screen.waitFor(() => submitted.length === 1, 'the buyer confirms the exact quote')
      expect(submitted[0]!.lines).toEqual(quotes.at(-1)!)
      expect(submitted[0]!.lines).toHaveLength(MAX_ADDED_LINES - 1)
      expect(submitted[0]!.expectedCents).toBe(2400 + (MAX_ADDED_LINES - 2) * 300)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a buyer adds food and a tip to a placed order from tracking, paying a paid order separately', async () => {
    const uuid = '08bbed5d-99f1-44fe-8874-7440594d0973'
    const quotes: any[] = []
    const made: any[] = []
    const opened: any[] = []
    const pendingTip = Promise.withResolvers<object>()
    let confirmed = 0
    let paid = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'change-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      capabilities: ['browser', 'crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return uuid
        if (module === 'Browser' && method === 'open') {
          opened.push(args)
          return { cancelled: false }
        }
      },
      api(path, request) {
        if (path.endsWith('/issues'))
          return { data: [], canReport: false, reportableItems: [] }
        if (path.endsWith('/menu')) {
          return { data: { business: { slug: 'fixture-kitchen' }, sections: [{ name: 'Mains', items: [
            { id: 5, name: 'Elote', priceCents: 450, availableAtMenuTime: true, groups: [] },
            { id: 6, name: 'Taco plate', priceCents: 900, availableAtMenuTime: true, groups: [{ id: 1, name: 'Filling', min: 1, max: 1, options: [{ id: 2, name: 'Beef', priceDeltaCents: 150, isDefault: false }] },
              { id: 2, name: 'Sides', min: 0, max: 1, layout: 'visual-grid', options: [{ id: 3, name: 'Rice', priceDeltaCents: 0, isDefault: false }] }] },
          ] }] } }
        }
        if (path.endsWith('/adjustments/quote')) {
          const body = JSON.parse(String(request.body))
          quotes.push(body)
          if (body.lines?.[0]?.productId === 6) {
            return { data: {
              kind: 'items', amountCents: 1155, needsPayment: paid, pricing: { totalCents: 2955 }, currency: 'usd', arrival: null,
              breakdown: [{ key: 'items', cents: 1050 }, { key: 'service', cents: 105 }],
            } }
          }
          const amountCents = body.kind === 'tip' ? body.tipCents : 450 * body.lines[0].quantity
          return { data: { kind: body.kind, amountCents, needsPayment: paid, pricing: { totalCents: 1800 + amountCents }, currency: 'usd', arrival: null } }
        }
        if (path.endsWith('/adjustments/chg-2/native'))
          return { data: { state: 'payment', path: '/payment/native#grantfixture.' + 'a'.repeat(43) } }
        if (path.endsWith('/adjustments/chg-2/confirm')) {
          confirmed += 1
          return { data: { ok: true } }
        }
        if (path.endsWith('/adjustments')) {
          if (request?.method === 'POST') {
            const body = JSON.parse(String(request.body))
            made.push(body)
            if (paid)
              return pendingTip.promise
            return { data: { adjustment: { id: 'chg-' + made.length, kind: body.kind, amountCents: body.expectedCents, status: paid ? 'pending' : 'applied', needsPayment: paid }, quote: {} } }
          }
          return { data: { paid, tipCents: 0, subtotalCents: 2000, totalCents: 1800, currency: 'usd', market: 'los-angeles', changes: {}, adjustments: [] } }
        }
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: path.endsWith(nextCode) ? 'Replacement Kitchen' : 'Fixture Kitchen', slug: 'fixture-kitchen' },
          items: [{ name: 'Tacos', quantity: 2 }], totalCents: 1800, changes: { items: true, tip: true, priority: false, address: false },
        } }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-items')), 'a change the server allows is offered')
      expect(screen.byTestID('native-track-change-priority')).toBeFalsy()
      await screen.settle()
      screen.newParams({ code: firstCode, edit: 'items' })
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-more-5')), 'the menu lists what can be added')
      expect(screen.byTestID('native-track-change-more-6')?.props.accessibilityLabel).toBe('Add Taco plate')
      expect(screen.byTestID('native-track-change-confirm')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-track-change-more-6')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-dish-option-2') && screen.byTestID('native-dish-option-3')), 'choose a filling')
      expect(screen.byTestID('native-dish-add-cta')?.children.some(child =>
        typeof child !== 'string' && child.type === 'Text' && child.children.includes('Add to order'))).toBe(true)
      const tabBar = () => screen.bars.findLast(options => 'tabBarHidden' in options)
      const trackingHidden = () => !isNativeVisible(screen, 'native-track-scroll')
      expect(trackingHidden()).toBe(true)
      expect(tabBar()).toEqual({ tabBarHidden: true })
      screen.press(screen.all().find(node => node.props.accessibilityLabel === 'Cancel')!)
      await screen.waitFor(() => !trackingHidden(), 'cancelling the dish returns to the order')
      expect(tabBar()).toEqual({ tabBarHidden: false })
      screen.press(screen.byTestID('native-track-change-more-6')!)
      await screen.waitFor(() => trackingHidden() && Boolean(screen.byTestID('native-dish-option-2')), 'the dish takes over the screen again')
      const option = (id: number) => screen.byTestID('native-dish-option-' + id)!
      expect(option(2)?.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Beef · +$1.50', accessibilityState: { selected: false } })
      expect(option(3)?.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Rice', accessibilityState: { selected: false } })
      screen.press(option(2))
      screen.press(option(3))
      await screen.waitFor(() => screen.byTestID('native-dish-add-cta')?.props.disabled === false, 'the required choice enables Add to order')
      expect(option(2).props.accessibilityState).toEqual({ selected: true })
      expect(option(3).props.accessibilityState).toEqual({ selected: true })
      screen.press(screen.byTestID('native-dish-add-cta')!)
      await screen.waitFor(() => quotes.length === 1 && Boolean(screen.byTestID('native-track-remove-line-1')), 'review both choices')
      expect(trackingHidden()).toBe(false)
      expect(tabBar()).toEqual({ tabBarHidden: false })
      await screen.waitFor(() => screen.texts().includes('New total · $29.55'), 'show the full cost of the configured plate')
      expect(screen.texts()).toContain('Service fee · $1.05')
      expect(screen.texts()).toContain('Food and drink · $10.50')
      expect(quotes.at(-1)?.lines[0].modifierIds).toEqual([2, 3])
      screen.press(screen.byTestID('native-track-remove-line-1')!)
      await screen.waitFor(() => !screen.byTestID('native-track-remove-line-1'), 'remove the configured plate')
      screen.press(screen.byTestID('native-track-change-more-5')!)
      await screen.waitFor(() => screen.texts().includes('New total · $22.50'), 'the addition is priced')
      expect(quotes.at(-1)).toEqual({ kind: 'items', lines: [{ productId: 5, quantity: 1, modifierIds: [], notes: '' }] })
      expect(screen.texts()).toContain('You have not paid yet, so this is added to what you pay.')
      screen.press(screen.byTestID('native-track-change-confirm')!)
      await screen.waitFor(() => screen.texts().includes('Your order was updated.'), 'an unpaid order changes at once')
      expect(made[0]).toMatchObject({ kind: 'items', expectedCents: 450 })
      expect(opened).toEqual([])

      paid = true
      await screen.settle()
      screen.press(screen.byTestID('native-track-change-tip')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-tip-15')), 'tip presets are offered')
      screen.press(screen.byTestID('native-track-change-tip-15')!)
      await screen.waitFor(() => screen.texts().includes('Add $3.00'), 'the tip is priced')
      expect(screen.texts()).toContain('Your order is already paid, so this is a separate payment.')
      screen.press(screen.byTestID('native-track-change-confirm')!)
      await screen.waitFor(() => made.length === 2, 'the tip submission is in flight')
      expect(screen.byTestID('native-track-change-items')?.props.disabled).toBe(true)
      expect(screen.byTestID('native-track-change-tip-amount')?.props.editable).toBe(false)
      expect(screen.byTestID('native-track-change-confirm')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-track-change-confirm')!)
      expect(made).toHaveLength(2)
      pendingTip.resolve({ data: { adjustment: { id: 'chg-2', needsPayment: true } } })
      await screen.waitFor(() => confirmed === 1, 'the separate charge is confirmed with the server')
      expect(opened).toHaveLength(1)
      expect(String(opened[0][0])).toBe(`${origin}/payment/native?return=${uuid.replaceAll('-', '')}#grantfixture.${'a'.repeat(43)}`)
      expect(opened[0][1]).toMatchObject({ mode: 'auth', callbackScheme: 'tipami' })
      await screen.waitFor(() => screen.texts().includes('Your order was updated.'), 'the paid tip is reported')

      await screen.settle()
      screen.press(screen.byTestID('native-track-change-tip')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-tip-15')), 'another tip can be drafted')
      screen.press(screen.byTestID('native-track-change-tip-15')!)
      await screen.waitFor(() => screen.texts().includes('Add $3.00'), 'the original order has an open quote')
      screen.newParams({ code: nextCode })
      await screen.waitFor(() => screen.texts().includes('Replacement Kitchen'), 'the replacement order is loaded')
      await screen.settle()
      expect(screen.byTestID('native-track-change-panel')?.style?.display).toBe('none')
      expect(screen.byTestID('native-track-change-confirm')?.props.disabled).toBe(true)
      expect(screen.texts()).not.toContain('Add $3.00')
      expect(made).toHaveLength(2)
    }
    finally {
      pendingTip.resolve({})
      screen.unmount()
    }
  }, 30_000)

  test.each([
    ['closing the browser', false],
    ['a browser error', true],
  ] as const)('resumes the same saved adjustment after %s', async (_reason, browserError) => {
    const requests: string[] = []
    let paid = false
    let browserOpens = 0
    let rechecking = false
    const recheck = Promise.withResolvers<void>()
    const changeId = 'a6380092-7599-4069-a4f0-4311aeec2a52'
    const sessionKey = `tipami.session:${origin}`
    const secureStorage: Record<string, string> = { [sessionKey]: 'resume-change-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' }
    const mount = async () => mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: sessionKey,
      secureStorage,
      capabilities: ['browser', 'crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
        if (module === 'Browser' && method === 'open') {
          browserOpens += 1
          paid = browserOpens === 2
          return { cancelled: !paid, ...(browserError ? { error: 'Native browser failed' } : {}) }
        }
      },
      async api(path, request) {
        if (request?.method === 'POST')
          requests.push(path)
        if (path.endsWith('/native'))
          return { data: { state: 'payment', path: '/payment/native#grantfixture.' + 'a'.repeat(43) } }
        if (path.endsWith('/confirm'))
          return paid ? { data: { ok: true } } : status(422, { message: 'The saved adjustment has not been paid.' })
        if (browserOpens === 1 && path === `/api/orders/track/${firstCode}`) {
          rechecking = true
          await recheck.promise
        }
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' },
          pendingChanges: paid ? [] : [{ id: changeId, kind: 'tip', amountCents: 300 }],
        } }
      },
    })
    const testID = `native-track-resume-change-${changeId}`
    const first = await mount()
    try {
      await first.waitFor(() => Boolean(first.byTestID(testID)), 'the saved change can be resumed')
      expect(first.texts()).toContain('Tip for your courier · $3.00')
      expect(first.texts()).toContain('Resume payment')
      await first.settle()
      first.press(first.byTestID(testID)!)
      const notice = browserError ? 'Payment could not open. Select Resume payment to try again.' : 'That payment is not confirmed yet.'
      await first.waitFor(() => first.texts().some(text => text.startsWith(notice)), 'the saved payment reports why it needs attention')
      expect(first.byTestID(testID)).toBeTruthy()
      await first.waitFor(() => rechecking, 'returning from payment refreshes tracking')
      expect(first.byTestID('native-track-scroll')?.props.refreshing).toBe(false)
    }
    finally {
      recheck.resolve()
      first.unmount()
    }

    const relaunched = await mount()
    try {
      await relaunched.waitFor(() => Boolean(relaunched.byTestID(testID)), 'the same change can be paid after relaunch')
      await relaunched.settle()
      relaunched.press(relaunched.byTestID(testID)!)
      await relaunched.waitFor(() => relaunched.texts().includes('Your order was updated.') && !relaunched.byTestID(testID), 'confirmed payment removes the saved change')
      const path = `/api/orders/track/${firstCode}/adjustments/${changeId}`
      expect(requests).toEqual([`${path}/native`, `${path}/confirm`, `${path}/native`, `${path}/confirm`])
    }
    finally {
      relaunched.unmount()
    }
  }, 30_000)

  test('a buyer adds a photo for the courier from tracking and can take it back', async () => {
    const uploads: any[] = []
    const removed: string[] = []
    let photos: Array<{ id: string, url: string, kind: string }> = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'photo-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      capabilities: ['files'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Files' && method === 'pickImage')
          return { path: '/tmp/door.jpg', name: 'door.jpg', type: 'image/jpeg', size: 2048, source: (args[0] as any).source }
      },
      api(path, request) {
        if (path.endsWith('/issues'))
          return { data: [], canReport: false, reportableItems: [] }
        if (path.endsWith('/photos') && request?.method === 'POST') {
          uploads.push(request.body)
          photos = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', url: '/api/order-photos/aaaa', kind: 'instruction' }]
          return status(201, { data: photos[0] })
        }
        if (path.includes('/photos/') && request?.method === 'DELETE') {
          removed.push(path.split('/').pop()!)
          photos = []
          return { data: { id: removed.at(-1) } }
        }
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' },
          deliveryAddress: '1 Fixture St', delivery: { dropoffOption: 'door', instructions: '', phone: '', editable: true },
          handoff: { photos: { instruction: photos, dish: [], dropoff: null } }, items: [], totalCents: 1800,
        } }
      },
    })
    const shown = (id: string) => screen.byTestID(id)?.style.display !== 'none'
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-photo-camera')) && shown('native-track-photos'), 'photos for the courier are offered')
      await screen.settle()
      screen.press(screen.byTestID('native-track-photo-camera')!)
      await screen.waitFor(() => uploads.length === 1, 'the photo is sent')
      const form = uploads[0]
      expect(form.get('kind')).toBe('instruction')
      expect(form.get('photo')).toMatchObject({ path: '/tmp/door.jpg', type: 'image/jpeg' })
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-photo-remove-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')), 'the photo is listed')
      expect(screen.ofType('Image').some(node => node.props.source?.uri === 'file:///tmp/door.jpg')).toBe(true)

      screen.press(screen.byTestID('native-track-photo-remove-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')!)
      await screen.waitFor(() => removed.length === 1 && !screen.byTestID('native-track-photo-remove-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 'the photo is taken back')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a refused photo is explained in the reader\'s language from its code, never the server\'s sentence', async () => {
    let refusal: { code?: string, message: string } = { code: 'too_large', message: 'Server sentence in English.' }
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      snapshots: { 'tipami-language': 'de' },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'photo-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      capabilities: ['files'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Files' && method === 'pickImage')
          return { path: '/tmp/door.jpg', name: 'door.jpg', type: 'image/jpeg', size: 2048, source: (args[0] as any).source }
      },
      api(path, request) {
        if (path.endsWith('/issues'))
          return { data: [], canReport: false, reportableItems: [] }
        if (path.endsWith('/photos') && request?.method === 'POST')
          return status(413, refusal)
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' },
          deliveryAddress: '1 Fixture St', delivery: { dropoffOption: 'door', instructions: '', phone: '', editable: true },
          handoff: { photos: { instruction: [], dish: [], dropoff: null } }, items: [], totalCents: 1800,
        } }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-photo-camera')), 'photos for the courier are offered')
      await screen.settle()
      screen.press(screen.byTestID('native-track-photo-camera')!)
      await screen.waitFor(() => screen.texts().some(text => text.includes('10 MB')), 'the refusal is explained')
      expect(screen.texts()).toContain(de.order_photos.too_large)
      expect(screen.texts()).not.toContain('Server sentence in English.')

      refusal = { message: 'Another English sentence.' }
      screen.press(screen.byTestID('native-track-photo-camera')!)
      await screen.waitFor(() => screen.texts().includes(de.order_photos.failed), 'an unknown refusal falls back to the general message')
      expect(screen.texts()).not.toContain('Another English sentence.')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('discards delayed snapshots from a previous tracking code', async () => {
    const stale = Promise.withResolvers<{ data: object }>()
    const first = { business: { name: 'Previous fixture kitchen' }, status: 'PENDING', orderType: 'DELIVERY' }
    const next = { ...first, business: { name: 'Current fixture kitchen' } }
    let delayFirst = false
    let firstStarted = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api(path) {
        if (path.endsWith(firstCode)) {
          if (delayFirst) {
            firstStarted = true
            return stale.promise
          }
          return { data: first }
        }
        expect(path).toBe(`/api/orders/track/${nextCode}`)
        return { data: next }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(first.business.name) && screen.streams.length === 1, 'the first tracking link is visible and subscribed')
      await screen.settle()
      delayFirst = true
      screen.streams[0]!.write(changed)
      await screen.waitFor(() => firstStarted, 'the old snapshot is still in flight')
      screen.newParams({ code: nextCode })
      await screen.waitFor(() => screen.texts().includes(next.business.name) && screen.streams.length === 2, 'the replacement link is visible and subscribed')
      expect(screen.streams[0]!.open).toBe(false)
      expect(screen.headers.filter(headers => headers['x-tracking-code']).map(headers => headers['x-tracking-code'])).toEqual([firstCode, nextCode])

      stale.resolve({ data: first })
      await screen.settle()
      expect(screen.texts()).toContain(next.business.name)
      expect(screen.texts()).not.toContain(first.business.name)
      expect(screen.streams[1]!.open).toBe(true)
    }
    finally {
      stale.resolve({ data: first })
      screen.unmount()
    }
    expect(screen.streams.some(stream => stream.open)).toBe(false)
  }, 30_000)

  test('shows a pull-to-refresh failure when an automatic update is already in flight', async () => {
    const pending = Promise.withResolvers<{ data: object }>()
    const snapshot = { data: { status: 'PENDING', orderType: 'PICKUP', business: { name: 'Fixture Kitchen' } } }
    let automaticStarted = false
    let pauseAutomatic = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api() {
        if (!pauseAutomatic)
          return snapshot
        if (automaticStarted)
          return status(503)
        automaticStarted = true
        return pending.promise
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && screen.streams[0]?.open === true, 'the tracker is visible and subscribed')
      await screen.settle()
      pauseAutomatic = true
      screen.streams[0]!.write(changed)
      await screen.waitFor(() => automaticStarted, 'an automatic snapshot is pending')
      expect(screen.byTestID('native-track-scroll')?.props.refreshing).toBe(false)
      screen.press(screen.byTestID('native-track-scroll')!, 'onRefresh')
      await screen.waitFor(() => screen.byTestID('native-track-scroll')?.props.refreshing === true, 'the pending user refresh shows progress')
      pending.resolve(snapshot)
      await screen.waitFor(() => screen.texts().includes('Could not load tracking details.'), 'the manual refresh failure is visible')
      expect(screen.texts()).toContain('Fixture Kitchen')
      expect(screen.byTestID('native-track-scroll')?.props.refreshing).toBe(false)
    }
    finally {
      pending.resolve(snapshot)
      screen.unmount()
    }
  }, 30_000)

  test('checks for order changes while the screen is visible on a host without streaming', async () => {
    const timerId = -1
    let poll: (() => void) | undefined
    let orderStatus = 'PENDING'
    let supportReads = 0
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['fetch'],
      globals: {
        setTimeout(handler: () => void, delay: number) {
          if (delay !== 15_000)
            return setTimeout(handler, delay)
          poll = () => {
            poll = undefined
            handler()
          }
          return timerId
        },
        clearTimeout(timer: ReturnType<typeof setTimeout> | typeof timerId) {
          if (timer === timerId)
            poll = undefined
          else
            clearTimeout(timer)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api(path) {
        if (path.endsWith('/issues')) {
          supportReads++
          return status(403, {})
        }
        return { data: { status: orderStatus, orderType: 'DELIVERY', handoff: { mine: false } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Order received') && Boolean(poll), 'tracking schedules a snapshot check')
      orderStatus = 'PROCESSING'
      poll!()
      await screen.waitFor(() => screen.texts().includes('Being prepared') && Boolean(poll), 'the scheduled check updates the visible status')
      screen.background()
      await screen.waitFor(() => !poll, 'backgrounding cancels the scheduled check')

      screen.resume()
      await screen.waitFor(() => Boolean(poll), 'foregrounding schedules the next check')
      orderStatus = 'DELIVERED'
      poll!()
      await screen.waitFor(() => screen.texts().includes('Delivered') && !poll, 'a completed order stops the scheduled checks')
      expect(screen.streams).toEqual([])
      expect(supportReads).toBe(0)
      expect(screen.byTestID('native-track-support-retry')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('loads a warm deep link opened while the host is transiently inactive', async () => {
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      platform: 'android',
      // Warm singleTask Android links run onPause (inactive) -> onNewIntent -> onResume.
      initialAppState: 'inactive' as 'active',
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api: () => ({ data: { status: 'DELIVERED', orderType: 'DELIVERY', business: { name: 'Fixture Kitchen' } } }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Delivered'), 'tracking loads during an inactive warm-link handoff')
      screen.background()
      await screen.waitFor(() => !screen.streams.some(stream => stream.open), 'backgrounding still stops tracking')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('edits an owned delivery and keeps saved instructions when an older snapshot arrives', async () => {
    const old = {
      orderType: 'DELIVERY', status: 'SHIPPED', totalCents: 2411,
      deliveryAddress: '10 Market Square, Wuppertal',
      delivery: { dropoffOption: 'door', instructions: 'Ring at the courtyard gate', phone: '', editable: true },
    }
    const updated = { ...old, delivery: { ...old.delivery, dropoffOption: 'hand', instructions: 'Meet me in the courtyard', phone: '+12025550110' } }
    const stale = Promise.withResolvers<{ data: object }>()
    const fresh = Promise.withResolvers<{ data: object }>()
    const locked = Promise.withResolvers<ReturnType<typeof status>>()
    const writes: unknown[] = []
    const announced: string[] = []
    let deferRead = false
    let readingOld = false
    let followingReadStarted = false
    let lockReadStarted = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get') {
          if (args[0] === 'tipami.visitor')
            return 'nativetrackingfixture'
          if (args[0] === `tipami.session:${origin}`)
            return 'fixture-buyer-bearer'
        }
      },
      api(path, request) {
        if (path.endsWith('/delivery')) {
          expect(path).toBe(`/api/orders/track/${firstCode}/delivery`)
          expect(request.method).toBe('POST')
          expect(request.headers?.Authorization).toBe('Bearer fixture-buyer-bearer')
          writes.push(JSON.parse(String(request.body)))
          if (writes.length === 3)
            return status(409)
          return writes.length === 1 ? status(503) : { data: updated }
        }
        if (path.endsWith(nextCode)) {
          return { data: { ...old, delivery: { ...old.delivery, editable: false, instructions: '', phone: '' } } }
        }
        if (deferRead && !readingOld) {
          readingOld = true
          return stale.promise
        }
        if (writes.length === 3) {
          lockReadStarted = true
          return locked.promise
        }
        if (writes.length === 2) {
          followingReadStarted = true
          return fresh.promise
        }
        return { data: old }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(old.deliveryAddress) && screen.streams[0]?.open === true, 'the buyer sees the delivery summary')
      expect(screen.texts()).toContain(old.delivery.instructions)
      expect(screen.byTestID('native-track-edit-delivery')).toBeDefined()
      screen.background()
      await screen.waitFor(() => !screen.streams[0]!.open, 'the owner snapshot is no longer active')
      screen.newParams({ code: firstCode, edit: 'delivery' })
      screen.resume()
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-delivery-instructions')), 'the delivery editor opens')
      screen.press(screen.byTestID('native-track-dropoff-hand')!)
      screen.type(screen.byTestID('native-track-delivery-instructions')!, updated.delivery.instructions)
      screen.type(screen.byTestID('native-track-delivery-phone')!, updated.delivery.phone)
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => screen.texts().includes('That could not be saved. Try again.'), 'a failed save leaves editing available')

      deferRead = true
      screen.streams.find(stream => stream.open)!.write(changed)
      await screen.waitFor(() => readingOld, 'a tracking read from before the save is pending')
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => screen.texts().includes(updated.delivery.instructions), 'the saved delivery summary is visible')
      expect(writes).toEqual(Array.from({ length: 2 }, () => ({ dropoffOption: 'hand', deliveryInstructions: updated.delivery.instructions, contactPhone: updated.delivery.phone })))

      stale.resolve({ data: old })
      await screen.waitFor(() => followingReadStarted, 'the refresh after the stale reply is pending')
      expect(screen.texts()).toContain(updated.delivery.instructions)
      expect(screen.texts()).toContain(updated.delivery.phone)
      expect(screen.texts()).not.toContain(old.delivery.instructions)
      fresh.resolve({ data: updated })
      await screen.settle()

      screen.press(screen.byTestID('native-track-edit-delivery')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-save-delivery')), 'the buyer can reopen the editor')
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => lockReadStarted && screen.texts().includes('These details can no longer be changed for this order.'), 'the delivery locks while the follow-up is pending')
      expect(screen.byTestID('native-track-save-delivery')).toBeUndefined()
      expect(announced).toEqual(['That could not be saved. Try again.', 'Saved', 'These details can no longer be changed for this order.'])
      locked.resolve(status(503))
      await screen.settle()
      expect(screen.byTestID('native-track-save-delivery')).toBeUndefined()

      screen.newParams({ code: nextCode, edit: 'delivery' })
      await screen.waitFor(() => screen.streams.length === 3 && screen.texts().includes(old.deliveryAddress), 'a shared link shows the public delivery summary')
      expect(screen.byTestID('native-track-edit-delivery')).toBeUndefined()
      expect(screen.byTestID('native-track-delivery-instructions')).toBeUndefined()
      expect(screen.texts()).not.toContain(updated.delivery.instructions)
      expect(screen.texts()).not.toContain(updated.delivery.phone)
    }
    finally {
      stale.resolve({ data: old })
      fresh.resolve({ data: updated })
      locked.resolve(status(503))
      screen.unmount()
    }
  }, 30_000)

  test('does not submit an old buyer’s delivery draft after the secure session changes', async () => {
    const sessionKey = `tipami.session:${origin}`
    const privateDetails = { dropoffOption: 'door', instructions: 'Private handoff instructions', phone: '+12025550110', editable: true }
    const snapshot = { status: 'PROCESSING', orderType: 'DELIVERY', delivery: privateDetails, deliveryAddress: '10 Market Square', items: [{ name: 'Soup', quantity: 1, modifiers: ['Basil'] }] }
    const publicSnapshot = { ...snapshot, items: [{ name: 'Soup', quantity: 1 }], delivery: { ...privateDetails, instructions: '', phone: '', editable: false } }
    const stale = Promise.withResolvers<{ data: typeof snapshot }>()
    const mutations: string[] = []
    let delayOld = false
    let oldReadStarted = false
    let newReadStarted = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'initial-tracking-buyer', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/delivery')) {
          mutations.push(request.headers?.Authorization ?? '')
          return status(409)
        }
        if (request.headers?.Authorization !== 'Bearer initial-tracking-buyer') {
          newReadStarted = true
          return { data: publicSnapshot }
        }
        if (delayOld) {
          oldReadStarted = true
          return stale.promise
        }
        return { data: snapshot }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(privateDetails.instructions) && screen.streams[0]?.open === true, 'the buyer owns the delivery')
      await screen.settle()
      screen.press(screen.byTestID('native-track-edit-delivery')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-save-delivery')), 'the buyer has an open editor')
      delayOld = true
      screen.streams[0]!.write(changed)
      await screen.waitFor(() => oldReadStarted, 'the initial buyer has an outstanding read')

      screen.setSessionToken('next-tracking-buyer')
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => newReadStarted && !screen.byTestID('native-track-save-delivery'), 'the new buyer receives the shared tracking view')
      stale.resolve({ data: snapshot })
      await screen.settle()
      expect(mutations).toEqual([])
      expect(screen.texts()).not.toContain(privateDetails.instructions)
      expect(screen.texts()).not.toContain(privateDetails.phone)
      expect(screen.texts()).not.toContain('Basil')
      expect(screen.byTestID('native-track-edit-delivery')).toBeUndefined()
    }
    finally {
      stale.resolve({ data: snapshot })
      screen.unmount()
    }
  }, 30_000)

  test('keeps native receipt row nodes attached to their rowKey when a live refresh reorders identical dish names (#366)', async () => {
    const first = [
      { rowKey: 'item-olives', name: 'Pizza', quantity: 1, modifiers: ['Olives'] },
      { rowKey: 'item-basil', name: 'Pizza', quantity: 1, modifiers: ['Basil'] },
    ]
    const reversed = [first[1]!, first[0]!]
    let refreshCount = 0
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get') {
          if (args[0] === 'tipami.visitor')
            return 'nativetrackingfixture'
          if (args[0] === `tipami.session:${origin}`)
            return 'fixture-buyer-bearer'
        }
      },
      api(path) {
        if (path === `/api/orders/track/${firstCode}`) {
          refreshCount += 1
          return {
            data: {
              status: 'PROCESSING',
              orderType: 'PICKUP',
              currency: 'usd',
              business: { name: 'Demo Kitchen', slug: 'demo-kitchen' },
              items: refreshCount === 1 ? first : reversed,
              totalCents: 2400,
            },
          }
        }
        return { data: [] }
      },
    })
    try {
      const nodeFor = (label: string) => screen.ofType('Text').find(node => node.children.includes(label))
      const rowOf = (nodeId: string) => screen.ofType('View').find(v => v.children.some(c => typeof c !== 'string' && c.id === nodeId))
      await screen.waitFor(() => Boolean(nodeFor('Olives')) && Boolean(nodeFor('Basil')) && screen.streams[0]?.open === true, 'both receipt rows mount')
      const olivesBefore = nodeFor('Olives')!.id
      const basilBefore = nodeFor('Basil')!.id
      const olivesRowBefore = rowOf(olivesBefore)!.id
      const basilRowBefore = rowOf(basilBefore)!.id

      screen.streams[0]!.write(changed)
      await screen.waitFor(() => refreshCount >= 2, 'live refresh returns the reversed receipt rows')
      await screen.settle()

      const olivesAfter = nodeFor('Olives')!
      const basilAfter = nodeFor('Basil')!
      expect(olivesAfter.id).toBe(olivesBefore)
      expect(basilAfter.id).toBe(basilBefore)
      expect(rowOf(olivesAfter.id)!.id).toBe(olivesRowBefore)
      expect(rowOf(basilAfter.id)!.id).toBe(basilRowBefore)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)
})

test('tracking and account actions keep readable button labels in both native themes', async () => {
  const origin = 'https://tipami.example.invalid'
  const { code } = await compileNativeBundle({
    screens: Object.fromEntries(['Track', 'Account', 'Orders'].map(name => [name, join(process.cwd(), 'resources/native', `${name}.stx`)])),
    initialScreen: 'Track',
    root: process.cwd(),
    minify: true,
  })
  const restaurant = 'Demo Kitchen'
  const shopper = 'Synthetic shopper'
  const order = { id: 1, status: 'PENDING', orderType: 'PICKUP', businessName: restaurant, canPay: true, trackingToken: 'sandbox-order' }
  const cases = [
    { name: 'Track', labels: ['Order more'], content: restaurant },
    { name: 'Account', labels: ['Sign out', 'Use device language'], content: shopper },
    { name: 'Account', labels: ['Try again'], content: 'Could not load your account.', viewerUnavailable: true },
    { name: 'Orders', labels: ['Track order'], content: restaurant },
  ]
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const { name, labels, content, viewerUnavailable } of cases) {
      const screen = mountNativeScreen(code, name, {
        appURL: origin,
        apiBase: origin,
        params: { code: 'sandbox-order' },
        secureStorage: { [`tipami.session:${origin}`]: 'contrast-fixture-token', 'tipami.visitor': 'nativecontrastfixture' },
        viewportWidth: 320,
        colorScheme,
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return screen.secureStorage[String(args[0])] ?? null
        },
        api(path) {
          if (path === '/api/me')
            return viewerUnavailable ? status(503) : { data: { user: { name: shopper } } }
          if (path === '/api/orders/mine')
            return { data: [order, { ...order, id: 2, canPay: false }] }
          return { data: { ...order, business: { name: restaurant, slug: 'demo-kitchen' } } }
        },
      })
      try {
        await screen.waitFor(() => screen.texts().includes(content), `${name} loads its visible content`)
        for (const label of labels) {
          const buttons = () => screen.ofType('Pressable').filter(button => button.style.display !== 'none'
            && button.children.some(child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label)))
          const count = name === 'Orders' ? 2 : 1
          await screen.waitFor(() => buttons().length === count, `${name} renders ${label} in ${colorScheme}`)
          const actions = buttons()
          expect(new Set(actions.map(button => button.style.backgroundColor)).size).toBe(count)
          for (const button of actions) {
            const background = expectReadableAction(screen.all(), button, label)
            if (name === 'Track')
              expect(background < 0.5).toBe(colorScheme === 'dark')
          }
          if (name === 'Track') {
            screen.press(actions[0]!)
            await screen.waitFor(() => screen.opened.length > 0, 'Order more opens the tracked restaurant')
            expect(screen.opened).toEqual(['/places/demo-kitchen'])
          }
        }
      }
      finally {
        screen.unmount()
      }
    }
  }
}, 60_000)
