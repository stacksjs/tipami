import type { NativeNode } from '@stacksjs/stx/native/testing'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { isNativeVisible, mountNativeScreen } from '../support/native-screen'
import { status } from '@stacksjs/stx/native/testing'
import { createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import { GROUP_LOAD_HEADER, parseGroupLoad } from '../../resources/lib/native-group-resume'

/** Whether `node` is `target` or holds it somewhere below. */
function contains(node: NativeNode | string, target: NativeNode): boolean {
  if (typeof node === 'string')
    return false
  return node === target || node.children.some(child => contains(child, target))
}

describe('native group orders', () => {
  function groupClock(schedule: (callback?: () => void) => void) {
    const groupTimerId = -1
    return {
      setTimeout(callback: () => void, delay: number) {
        if (delay !== 5_000)
          return setTimeout(callback, delay)
        schedule(() => {
          schedule()
          callback()
        })
        return groupTimerId
      },
      clearTimeout(timer: ReturnType<typeof setTimeout> | typeof groupTimerId) {
        if (timer === groupTimerId)
          schedule()
        else
          clearTimeout(timer)
      },
    }
  }

  const origin = 'https://tipami.example.invalid'
  const slug = 'fixture-kitchen'
  const code = 'groupfixture0000000000ab'
  const sessionKey = `tipami.session:${origin}`
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  async function screens() {
    bundle ??= compileNativeBundle({
      screens: {
        Place: join(process.cwd(), 'resources/native/Place.stx'),
        Checkout: join(process.cwd(), 'resources/native/Checkout.stx'),
      },
      initialScreen: 'Place',
      root: process.cwd(),
      minify: true,
    })
    return (await bundle).code
  }

  const pizza = { id: 1, name: 'Pizza Margherita', description: '', priceCents: 900, groups: [], allergens: [] }
  const menu = { data: { business: { name: 'Fixture Kitchen', currency: 'eur', offersPickup: true, offersDelivery: true }, sections: [{ name: 'Pizza', items: [pizza] }] } }
  const detail = { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }

  function line(id: number, quantity: number) {
    return { id, productId: 1, name: pizza.name, quantity, modifierIds: [], labels: [], notes: '', unitCents: 900, lineCents: 900 * quantity }
  }

  /** The group as the server describes it to one viewer. */
  function view(options: { viewer: 'Ada' | 'Ben', status?: string, ada: number, ben: number, myName?: string }) {
    const members = [
      { name: 'Ada', host: true, mine: options.viewer === 'Ada', lines: options.ada ? [line(5, options.ada)] : [] },
      ...(options.ben ? [{ name: 'Ben', host: false, mine: options.viewer === 'Ben', lines: [line(7, options.ben)] }] : []),
    ].map(member => ({ ...member, subtotalCents: member.lines.reduce((sum, entry) => sum + entry.lineCents, 0) }))
    return {
      code,
      status: options.status ?? 'open',
      hostName: 'Ada',
      isHost: options.viewer === 'Ada',
      myName: options.myName ?? (options.viewer === 'Ada' ? 'Ada' : ''),
      business: { slug, name: 'Fixture Kitchen', currency: 'eur' },
      expiresAt: '2026-12-05T12:00:00.000Z',
      members,
      memberCount: members.length,
      lineCount: members.reduce((sum, member) => sum + member.lines.length, 0),
      subtotalCents: members.reduce((sum, member) => sum + member.subtotalCents, 0),
      trackingToken: null,
    }
  }

  function visibleButton(screen: ReturnType<typeof mountNativeScreen>, label: string) {
    return screen.ofType('Pressable').find(node => node.style.display !== 'none' && node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
  }

  /** Whether this node, or anything it sits in, is hidden. */
  function hiddenWithin(screen: ReturnType<typeof mountNativeScreen>, node: NativeNode): boolean {
    for (let current: NativeNode | undefined = node; current; current = screen.all().find(parent => parent.children.includes(current!))) {
      if (current.style.display === 'none')
        return true
    }
    return false
  }

  const shown = isNativeVisible

  test('the host starts a group beside Delivery and Pickup, shares it, sees the others and checks out with its code', async () => {
    const shares: any[] = []
    const sentLines: unknown[] = []
    const statuses: unknown[] = []
    const previousAppearance = Promise.withResolvers<void>()
    const stalePoll = Promise.withResolvers<void>()
    let pollGroup: (() => void) | undefined
    let guestQuantity = 2
    let holdPoll: Promise<void> | undefined
    let groupReads = 0
    let started: unknown
    let ada = 0
    let groupStatus = 'open'
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      capabilities: ['share'],
      globals: groupClock(callback => pollGroup = callback),
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'group-host-fixture', 'tipami.visitor': 'grouphostfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Share' && method === 'share') {
          shares.push(args[0])
          return true
        }
      },
      async api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path === '/api/groups') {
          started = JSON.parse(String(request.body))
          return { data: view({ viewer: 'Ada', ada, ben: 0 }) }
        }
        if (path === `/api/groups/${code}/lines`) {
          const body = JSON.parse(String(request.body))
          sentLines.push(body)
          ada = body.lines.reduce((sum: number, entry: { quantity: number }) => sum + entry.quantity, 0)
          return { data: view({ viewer: 'Ada', ada, ben: guestQuantity, status: groupStatus }) }
        }
        if (path === `/api/groups/${code}/status`) {
          const body = JSON.parse(String(request.body))
          statuses.push(body)
          groupStatus = body.status
          return { data: view({ viewer: 'Ada', ada, ben: guestQuantity, status: groupStatus }) }
        }
        if (path.startsWith(`/api/groups/${code}?`)) {
          groupReads++
          const snapshot = view({ viewer: 'Ada', ada, ben: guestQuantity, status: groupStatus })
          const pending = holdPoll
          holdPoll = undefined
          if (pending)
            await pending
          return { data: snapshot }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(pizza.name) && shown(screen, 'native-place-group'), 'the group button sits beside the handoff toggle')
      const handoff = screen.byTestID('native-place-handoff')!
      const inHandoff = (id: string): boolean => {
        const walk = (node: NativeNode): boolean => node.props.testID === id || node.children.some(child => typeof child !== 'string' && walk(child))
        return walk(handoff)
      }
      expect(inHandoff('native-place-group')).toBe(true)
      expect(inHandoff('native-place-handoff-delivery')).toBe(true)

      await screen.settle()
      const menuScroll = screen.byTestID('native-place-scroll')!
      const layout = screen.all().find(node => node.children.includes(menuScroll))!
      const fullHeight = () => layout.children.filter(child => typeof child !== 'string' && child.style.display !== 'none' && Number(child.style.flex) > 0)
      expect(fullHeight().map(child => typeof child !== 'string' && child.id)).toEqual([menuScroll.id])
      screen.press(screen.byTestID('native-place-group')!)
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the group sheet asks for the host’s name')
      expect(fullHeight()).toHaveLength(1)
      expect(menuScroll.style.display).toBe('none')
      expect(screen.texts()).toContain('Start a group order')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => screen.texts().includes('Add your name so the others know whose order this is.'), 'a name is required')
      screen.type(screen.byTestID('native-group-name')!, 'Ada')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => shares.length === 1, 'the link goes to the native share sheet')
      expect(started).toEqual({ businessSlug: slug, name: 'Ada' })
      expect(shares[0]).toEqual({
        title: 'Group order from Fixture Kitchen',
        text: 'Add what you want to our order from Fixture Kitchen.',
        url: `${origin}/places/${slug}?group=${code}`,
      })
      expect(shown(screen, 'native-group-sheet')).toBe(false)
      expect(screen.byTestID('native-group-banner-text')?.children.join('')).toBe('Your group order. Share the link and everybody adds their own.')

      // The host's basket is their part of the group, and they see everybody else's.
      await screen.settle()
      screen.press(visibleButton(screen, 'Add')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Add to basket')), 'the dish confirmation is visible')
      screen.press(visibleButton(screen, 'Add to basket')!)
      await screen.waitFor(() => sentLines.length === 1 && screen.texts().includes('2 × Pizza Margherita'), 'the line syncs and the others show up')
      expect(sentLines[0]).toEqual({ name: 'Ada', lines: [{ productId: 1, quantity: 1, modifierIds: [], notes: '' }] })
      expect(screen.texts()).toContain('Ben')
      await screen.waitFor(() => screen.byTestID('native-review-checkout')?.props.accessibilityLabel === 'View basket · 3', 'the basket counts everybody’s items')
      const removeGuestLine = screen.byTestID('native-group-remove-7')!
      expect(removeGuestLine.props.accessibilityLabel).toBe('Remove from the group order: Ben · Pizza Margherita')
      expect(removeGuestLine.style).toMatchObject({ width: 44, height: 44 })
      expect(screen.byTestID('native-group-subtotal')?.children.join('')).toContain('27')

      await screen.waitFor(() => Boolean(pollGroup), 'the visible group basket schedules its next refresh')
      screen.background()
      await screen.waitFor(() => !pollGroup, 'backgrounding cancels the group basket refresh')
      guestQuantity = 3
      screen.resume()
      await screen.waitFor(() => screen.byTestID('native-review-checkout')?.props.accessibilityLabel === 'View basket · 4' && Boolean(pollGroup), 'the foreground basket picks up the guest’s addition before the next timer')

      const firstAppearanceReads = groupReads
      holdPoll = previousAppearance.promise
      pollGroup!()
      await screen.waitFor(() => groupReads === firstAppearanceReads + 1 && Boolean(pollGroup), 'an old read is pending while the group is visible')
      pollGroup!()
      await screen.settle()
      expect(groupReads).toBe(firstAppearanceReads + 1)

      screen.disappear()
      await screen.waitFor(() => !pollGroup, 'leaving the restaurant cancels the group basket refresh')
      guestQuantity = 2
      screen.appear()
      await screen.waitFor(() => screen.byTestID('native-review-checkout')?.props.accessibilityLabel === 'View basket · 3' && Boolean(pollGroup), 'reopening the restaurant picks up the guest’s updated basket')

      previousAppearance.resolve()
      await screen.settle()
      expect(screen.byTestID('native-review-checkout')?.props.accessibilityLabel).toBe('View basket · 3')

      const readsBeforeLock = groupReads
      holdPoll = stalePoll.promise
      pollGroup!()
      await screen.waitFor(() => groupReads === readsBeforeLock + 1, 'an older group read is still pending')
      screen.press(screen.byTestID('native-group-lock')!)
      await screen.waitFor(() => screen.texts().includes('Take additions again'), 'the host stops additions')
      expect(statuses).toEqual([{ status: 'locked' }])
      stalePoll.resolve()
      await screen.settle()
      expect(screen.texts()).toContain('Take additions again')

      await screen.settle()
      screen.press(screen.byTestID('native-review-checkout')!)
      await screen.waitFor(() => screen.opened.includes(`/checkout/${slug}?fulfilment=pickup`), 'the host goes on to checkout')
    }
    finally {
      previousAppearance.resolve()
      stalePoll.resolve()
      screen.unmount()
    }

    // Checkout reads the group this buyer started here and orders it by its code.
    const stored = { ...screen.secureStorage }
    const host = { secureStorage: { get: (key: string) => stored[key] ?? null } }
    expect((await nativeCheckout(createNativeApi(host, origin), host, slug).read()).group).toEqual({ code, name: 'Ada' })
    const quotes: any[] = []
    const splits: any[] = []
    let groupResponse: 'unavailable' | 'guest' | 'expired' | 'locked' = 'unavailable'
    const checkout = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug, fulfilment: 'pickup' },
      sessionTokenKey: sessionKey,
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return checkout.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path.startsWith(`/api/groups/${code}?`)) {
          if (groupResponse === 'unavailable')
            return status(503)
          return { data: { splitAvailable: true, ...view({ viewer: groupResponse === 'guest' ? 'Ben' : 'Ada', ada: 1, ben: 2, status: groupResponse === 'expired' ? 'expired' : 'locked' }) } }
        }
        if (path === '/api/groups/' + code + '/split') {
          splits.push(JSON.parse(String(request.body)))
          return status(503)
        }
        if (path === '/api/groups/' + code + '/split/mine')
          return { data: { isHost: true, businessSlug: slug, status: 'locked' } }
        if (path === '/api/orders/quote') {
          quotes.push(JSON.parse(String(request.body)))
          return { data: { subtotalCents: 2700, totalCents: 2700, discountCents: 0 } }
        }
        return { data: [] }
      },
    })
    try {
      const retry = () => checkout.byTestID('native-checkout-retry')
      async function expectBlocked(message: string) {
        await checkout.waitFor(() => checkout.texts().includes(message) && shown(checkout, 'native-checkout-retry'), message)
        const quoteButton = checkout.byTestID('native-quote-order')
        expect(!quoteButton || hiddenWithin(checkout, quoteButton)).toBe(true)
        expect(quotes).toEqual([])
      }
      await expectBlocked('Could not load the group order. Try again.')
      groupResponse = 'guest'
      checkout.press(retry()!)
      await expectBlocked('Only the person who started the group order can do that.')
      groupResponse = 'expired'
      checkout.press(retry()!)
      await expectBlocked('This group order is closed. It was open for a day.')
      groupResponse = 'locked'
      checkout.press(retry()!)
      await checkout.waitFor(() => shown(checkout, 'native-checkout-group'), 'retry restores the group checkout')
      expect(checkout.texts()).toContain('Group order · 2 people, 3 items')
      await checkout.settle()
      checkout.press(checkout.byTestID('native-quote-order')!)
      await checkout.waitFor(() => quotes.length === 1, 'the group is quoted')
      expect(quotes[0]).toMatchObject({ businessSlug: slug, fulfilment: 'pickup', groupCode: code, lines: [] })
      await checkout.waitFor(() => shown(checkout, 'native-group-split'), 'the host can choose separate payments')
      checkout.press(checkout.byTestID('native-group-split')!)
      await checkout.waitFor(() => splits.length === 1, 'the host freezes the reviewed basket')
      await checkout.waitFor(() => checkout.replaced.includes('/places/' + slug + '?group=' + code), 'recover the saved bill after a lost lock response')
      expect(splits).toHaveLength(1)
      expect(splits[0]).toMatchObject({ groupCode: code, fulfilment: 'pickup', expectedTotalCents: 2700, lines: [] })
    }
    finally {
      checkout.unmount()
    }
  }, 45_000)

  test('a slow private bill survives the next group poll and later refreshes', async () => {
    let poll: (() => void) | undefined
    let reads = 0
    const held = Promise.withResolvers<void>()
    const base = '/api/groups/' + code
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin, apiBase: origin, params: { slug, group: code },
      globals: groupClock(callback => poll = callback),
      sessionTokenKey: sessionKey,
      secureStorage: { 'tipami.visitor': 'groupslowbillfixture' },
      async api(path) {
        if (path.endsWith('/menu'))
          return menu
        if (path === '/api/businesses/' + slug)
          return detail
        if (path.startsWith(base + '?'))
          return { data: { ...view({ viewer: 'Ben', status: 'locked', ada: 1, ben: 1, myName: 'Ben' }), split: true } }
        if (path === base + '/split/mine') {
          reads++
          await held.promise
          return { data: {
            businessSlug: slug, status: 'locked', items: [], diners: [],
            share: { status: 'pending', uuid: 'own', amountCents: 950, currency: 'eur' },
          } }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => reads === 1 && Boolean(poll), 'the private bill is in flight')
      poll!()
      await screen.settle()
      expect(reads).toBe(1)
      held.resolve()
      await screen.waitFor(() => shown(screen, 'native-group-bill') && !hiddenWithin(screen, screen.byTestID('native-share-pay')!) && Boolean(poll), 'the first bill becomes payable')
      poll!()
      await screen.waitFor(() => reads === 2, 'later polls still refresh the bill')
    }
    finally {
      held.resolve()
      screen.unmount()
    }
  }, 45_000)

  for (const [viewer, locale, included] of [
    ['Ben', 'en', 'Tax included'],
    ['Ben', 'de', 'Enthaltene Steuer'],
    ['Ben', 'nl', 'Inclusief belasting'],
    ['Ada', 'en', 'Tax included'],
  ] as const) {
    test(`a locked bill resumes only ${viewer}'s share in ${locale} and reserves placement for the host`, async () => {
      const host = viewer === 'Ada'
      let paid = host
      let refundedCents = 0
      let placed = false
      let opened = ''
      const base = '/api/groups/' + code
      const screen = mountNativeScreen(await screens(), 'Place', {
        appURL: origin, apiBase: origin, params: { slug, group: code }, sessionTokenKey: sessionKey, capabilities: ['browser', 'crypto'],
        snapshots: { 'tipami-language': locale },
        secureStorage: { [sessionKey]: 'group-share-fixture', 'tipami.visitor': 'groupsharefixture' },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return screen.secureStorage[String(args[0])] ?? null
          if (module === 'Crypto' && method === 'randomUUID')
            return '12345678-1234-1234-1234-123456789abc'
          if (module === 'Browser' && method === 'open') {
            opened = String(args[0])
            return { cancelled: false }
          }
        },
        api(path, request) {
          if (path.endsWith('/menu'))
            return menu
          if (path === '/api/businesses/' + slug)
            return detail
          if (path.startsWith(base + '?'))
            return { data: { ...view({ viewer, status: placed ? 'ordered' : 'locked', ada: 1, ben: 1, myName: viewer }), split: true } }
          if (path === base + '/split/mine') {
            const status = paid ? 'paid' : 'pending'
            return { data: {
              isHost: host, businessSlug: slug, status: placed ? 'ordered' : 'locked', hasCard: Boolean(opened),
              share: { status, uuid: 'own', amountCents: 950, feeShareCents: 50, currency: 'eur' },
              fulfilment: host ? 'pickup' : 'delivery', scheduledFor: '2026-12-17T13:30:00.000Z',
              placeBy: '2026-12-17T12:00:00.000Z', timeZone: 'Europe/Berlin', includedTaxCents: 65, items: [{ rowKey: 'pizza-line', name: 'Pizza', quantity: 1, totalCents: 900 }],
              diners: [{ rowKey: viewer, name: viewer, mine: true, status }, { rowKey: host ? 'Ben' : 'Ada', name: host ? 'Ben' : 'Ada', mine: false, status: 'paid' }],
              receipt: paid ? { reference: 'own', refundedCents } : null,
              checkout: host ? { currency: 'eur', pricing: { totalCents: 1900 } } : undefined,
            } }
          }
          if (path === base + '/split/own/native')
            return { data: { state: 'payment', path: '/payment/native#own.' + 'a'.repeat(43) } }
          if (path === base + '/split/own/card') {
            paid = JSON.parse(String(request.body)).verify === true
            return { data: { paid } }
          }
          if (path === base + '/split/place') {
            placed = true
            return { data: { trackingToken: 'host-track' } }
          }
          return { data: [] }
        },
      })
      try {
        await screen.waitFor(() => shown(screen, 'native-group-bill'), 'the private bill loads')
        expect(screen.texts().some(text => text.includes(included))).toBe(true)
        expect(hiddenWithin(screen, screen.byTestID('native-place-handoff-pickup')!)).toBe(true)
        expect(hiddenWithin(screen, screen.byTestID('native-place-handoff-delivery')!)).toBe(true)
        const handoff = screen.byTestID('native-share-handoff')?.children.join('')
        expect(handoff).toContain(host ? 'Pickup' : locale === 'de' ? 'Lieferung' : locale === 'nl' ? 'Bezorgen' : 'Delivery')
        expect(handoff).toContain(locale === 'en' ? '2:30' : '14:30')
        expect(screen.byTestID('native-share-deadline')?.children.join('')).toContain(locale === 'en' ? '1:00' : '13:00')
        expect(hiddenWithin(screen, screen.byTestID('native-review-checkout')!)).toBe(true)
        expect(hiddenWithin(screen, screen.byTestID('native-group-lock')!)).toBe(true)
        if (!host) {
          expect(screen.byTestID('native-place-scroll')?.props.scrollTarget).toBeNull()
          const receipt = () => screen.byTestID('native-share-receipt')!
          expect(hiddenWithin(screen, receipt())).toBe(true)
          screen.press(screen.byTestID('native-share-pay')!)
          await screen.waitFor(() => !hiddenWithin(screen, screen.byTestID('native-share-receipt')!), 'the server confirms after browser return')
          expect(screen.byTestID('native-place-scroll')?.props.scrollTarget).toEqual({ id: 'native-group-banner', key: 1, animated: false })
          expect(opened).toBe(origin + (locale === 'en' ? '' : '/' + locale) + '/payment/native?return=12345678123412341234123456789abc#own.' + 'a'.repeat(43))
          expect(!hiddenWithin(screen, screen.byTestID('native-share-place')!)).toBe(false)
          expect(!hiddenWithin(screen, screen.byTestID('native-share-track')!)).toBe(false)
          const paidLabel = { en: 'Paid', de: 'Bezahlt', nl: 'Betaald' }[locale] + ' · own'
          const refundedLabel = { en: 'Refunded', de: 'Erstattet', nl: 'Terugbetaald' }[locale] + ' · own'
          expect(receipt().children.join('')).toBe(paidLabel)
          screen.background()
          placed = true
          refundedCents = 300
          screen.resume()
          await screen.waitFor(() => shown(screen, 'native-share-refund'), 'the bill shows a partial refund')
          expect(receipt().children.join('')).toBe(paidLabel)
          screen.background()
          refundedCents = 950
          screen.resume()
          await screen.waitFor(() => receipt().children.join('') === refundedLabel, 'the receipt reflects the full refund even when the original share remains paid')
          expect(receipt().props.accessibilityLiveRegion).toBe('polite')
        }
        else {
          expect(!hiddenWithin(screen, screen.byTestID('native-share-place')!)).toBe(true)
          screen.press(screen.byTestID('native-share-place')!)
          await screen.waitFor(() => placed && screen.opened.includes('/track?code=host-track'), 'the host sends one ticket and opens tracking')
        }
      }
      finally {
        screen.unmount()
      }
    }, 45_000)
  }

  test('a tipami:// group link joins the group as a guest, whose basket becomes their part of it', async () => {
    const favorites = Promise.withResolvers<{ data: never[] }>()
    const sentLines: any[] = []
    let ben = 0
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      // What the shell routes tipami://places/fixture-kitchen?group=… to.
      routeURL: `tipami://places/${slug}?group=${code}`,
      params: { slug, group: code },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'group-guest-fixture', 'tipami.visitor': 'groupguestfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/saved')
          return favorites.promise
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path === `/api/groups/${code}/lines`) {
          const body = JSON.parse(String(request.body))
          sentLines.push(body)
          ben = body.lines.reduce((sum: number, entry: { quantity: number }) => sum + entry.quantity, 0)
          return { data: view({ viewer: 'Ben', ada: 1, ben, myName: 'Ben' }) }
        }
        if (path.startsWith(`/api/groups/${code}?`))
          return { data: view({ viewer: 'Ben', ada: 1, ben, myName: ben ? 'Ben' : '' }) }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the link asks the guest for a name')
      expect(screen.texts()).toContain('Join the group order')
      expect(screen.texts()).toContain('You\'re adding to Ada\'s group order.')
      screen.type(screen.byTestID('native-group-name')!, 'Ben')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => !shown(screen, 'native-group-sheet') && shown(screen, 'native-group-banner'), 'the guest is in the group')
      expect(screen.byTestID('native-group-banner-text')?.children.join('')).toBe('You\'re adding to Ada\'s group order.')
      // Guests do not start their own group or check out.
      expect(shown(screen, 'native-place-group')).toBe(false)

      await screen.settle()
      screen.press(visibleButton(screen, 'Add')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Add to basket')), 'the dish confirmation is visible')
      screen.press(visibleButton(screen, 'Add to basket')!)
      await screen.waitFor(() => sentLines.length === 1, 'the guest’s line goes to the group')
      expect(sentLines[0]).toEqual({ name: 'Ben', lines: [{ productId: 1, quantity: 1, modifierIds: [], notes: '' }] })
      await screen.waitFor(() => shown(screen, 'native-group-guest-bar'), 'the bar says who checks out')
      // Guests have nothing to check out: the checkout button is hidden.
      expect(hiddenWithin(screen, screen.byTestID('native-review-checkout')!)).toBe(true)
      expect(screen.texts()).toContain('Whoever started the group checks out for everyone.')
      expect(screen.texts()).toContain('Ada · Host')
    }
    finally {
      favorites.resolve({ data: [] })
      screen.unmount()
    }
  }, 45_000)

  async function invitationScreen(read: (path: string, headers: Headers) => unknown, appOrigin = origin) {
    return mountNativeScreen(await screens(), 'Place', {
      appURL: appOrigin,
      apiBase: appOrigin,
      params: { slug, group: code },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'group-host-fixture', 'tipami.visitor': 'grouphostfixture' },
      async api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path.startsWith('/api/groups/'))
          return read(path, new Headers(request.headers))
        return { data: [] }
      },
    })
  }

  test('two diners named Ben keep separate rows and removal actions when the group changes order', async () => {
    const removed: number[] = []
    const screen = await invitationScreen((path) => {
      const match = path.match(/\/lines\/(\d+)\/remove$/)
      if (match)
        removed.push(Number(match[1]))
      const group = view({ viewer: 'Ada', ada: 1, ben: 0 })
      const guests = [[7, 10], [8]].map(ids => ids.filter(id => !removed.includes(id)))
        .filter(ids => ids.length).sort((a, b) => a[0]! - b[0]!)
      for (const ids of guests) {
        group.members.push({
          name: 'Ben', mine: false, host: false, subtotalCents: 900 * ids.length,
          lines: ids.map(id => ({ ...line(id, 1), notes: 'Dish ' + id })),
        })
        group.memberCount++
        group.lineCount += ids.length
        group.subtotalCents += 900 * ids.length
      }
      return { data: group }
    })
    try {
      const remove = (id: number) => screen.byTestID('native-group-remove-' + id)!
      const row = (id: number) => {
        const members = screen.byTestID('native-group-members')!
        return members.children.find((child): child is NativeNode => typeof child !== 'string' && contains(child, remove(id)))!
      }
      await screen.waitFor(() => Boolean(remove(10)), 'the host sees both guests')
      const first = row(7).id
      const second = row(8).id
      expect(first).not.toBe(second)
      expect(row(10).id).toBe(first)
      screen.press(remove(7))
      await screen.waitFor(() => !remove(7), 'the first guest now follows the other guest')
      expect(row(8).id).toBe(second)
      expect(row(10).id).toBe(first)
      expect(remove(8).props.accessibilityLabel).toContain('Ben · Pizza Margherita · Dish 8')
      screen.press(remove(8))
      await screen.waitFor(() => !remove(8), 'the second guest leaves')
      expect(removed).toEqual([7, 8])
      expect(row(10).id).toBe(first)
    }
    finally {
      screen.unmount()
    }
  })

  test('the compiled invitation screen reports load timing only to the local relay', async () => {
    for (const appOrigin of ['http://localhost:17227', origin]) {
      const readings: (string | null)[] = []
      const screen = await invitationScreen((path, headers) => {
        expect(path.startsWith(`/api/groups/${code}?`)).toBe(true)
        readings.push(headers.get(GROUP_LOAD_HEADER))
        return status(404)
      }, appOrigin)
      try {
        await screen.waitFor(() => shown(screen, 'native-group-link-error'), 'the invitation request finished')
        if (appOrigin === origin)
          expect(readings).toEqual([null])
        else
          expect(parseGroupLoad(readings[0])).not.toBeNull()
      }
      finally { screen.unmount() }
    }
  }, 45_000)

  test('a cold invitation mounts the restaurant controls only after the guest dismisses the sheet', async () => {
    const invitation = Promise.withResolvers<void>()
    let requested = false
    const screen = await invitationScreen(async () => {
      requested = true
      await invitation.promise
      return { data: view({ viewer: 'Ben', ada: 1, ben: 0, myName: '' }) }
    })
    try {
      await screen.waitFor(() => requested, 'the verified buyer requests the invitation')
      expect(shown(screen, 'native-place-preview')).toBe(true)
      expect(screen.texts()).toContain('Fixture Kitchen')
      expect(screen.byTestID('native-menu-item-action-1')).toBeUndefined()
      expect(screen.byTestID('native-place-group')).toBeUndefined()
      invitation.resolve()
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the join sheet opens')
      screen.newParams({ slug, dish: pizza.name })
      await screen.settle()
      expect(screen.byTestID('native-place-scroll')?.props.scrollTarget).toBeNull()
      expect(screen.byTestID('native-menu-item-action-1')).toBeUndefined()
      screen.press(screen.byTestID('native-group-close')!)
      await screen.waitFor(() => shown(screen, 'native-menu-item-action-1'), 'the restaurant is available after declining')
      expect(screen.byTestID('native-place-preview')).toBeUndefined()
      expect(screen.byTestID('native-place-scroll')?.props.scrollTarget).toEqual({ id: 'native-menu-search', key: 1, animated: false })
      expect(shown(screen, 'native-group-guest-bar')).toBe(false)
    }
    finally {
      invitation.resolve()
      screen.unmount()
    }
  }, 45_000)

  test('a missing invitation is visible even without a group banner', async () => {
    const screen = await invitationScreen(() => status(404))
    try {
      await screen.waitFor(() => shown(screen, 'native-group-link-error'), 'a missing link has a standalone message')
      expect(screen.texts()).toContain('No group order with that link.')
      expect(shown(screen, 'native-group-banner')).toBe(false)
      expect(shown(screen, 'native-group-link-retry')).toBe(false)
      screen.press(screen.byTestID('native-group-link-close')!)
      await screen.waitFor(() => !shown(screen, 'native-group-link-error'), 'the diner dismissed the missing link')
    }
    finally { screen.unmount() }
  }, 45_000)

  test('retrying a failed invitation preserves the current host basket until the new group loads', async () => {
    const other = 'groupfixture0000000000bc'
    let attempts = 0
    const screen = await invitationScreen(async (path) => {
      if (path.startsWith(`/api/groups/${code}?`))
        return { data: view({ viewer: 'Ada', ada: 2, ben: 0 }) }
      if (path.startsWith(`/api/groups/${other}?`)) {
        attempts++
        if (attempts === 1)
          throw new Error('Connection interrupted')
        if (attempts === 2)
          return status(503)
        return { data: { ...view({ viewer: 'Ben', ada: 1, ben: 0 }), code: other, hostName: 'Clara' } }
      }
      return { data: [] }
    })
    try {
      await screen.waitFor(() => shown(screen, 'native-group-banner'), 'the original basket loaded')
      screen.newParams({ slug, group: other })
      for (const attempt of [1, 2]) {
        await screen.waitFor(() => attempts === attempt && shown(screen, 'native-group-link-retry'), 'the requested group can be retried')
        expect(screen.texts()).toContain('Could not load the group order. Try again.')
        expect(screen.texts()).toContain('Adding as Ada')
        expect(screen.texts().join(' ')).not.toContain(other)
        screen.press(screen.byTestID('native-group-link-retry')!)
      }
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'retry opens the requested invitation')
      expect(screen.texts()).toContain("You're adding to Clara's group order.")
      expect(shown(screen, 'native-group-link-error')).toBe(false)
      expect(attempts).toBe(3)
    }
    finally { screen.unmount() }
  }, 45_000)

  test('returning to the current group invalidates an unfinished invitation', async () => {
    const other = 'groupfixture0000000000bc'
    const reply = Promise.withResolvers<void>()
    let opening = false
    const screen = await invitationScreen(async (path) => {
      if (path.startsWith(`/api/groups/${code}?`))
        return { data: view({ viewer: 'Ada', ada: 2, ben: 0 }) }
      if (path.startsWith(`/api/groups/${other}?`)) {
        opening = true
        await reply.promise
        throw new Error('Stale invitation')
      }
      return { data: [] }
    })
    try {
      await screen.waitFor(() => shown(screen, 'native-group-banner'), 'the host group loaded')
      screen.newParams({ slug, group: other })
      await screen.waitFor(() => opening, 'the invitation request started')
      screen.newParams({ slug, group: code })
      reply.resolve()
      await screen.settle()
      expect(screen.texts()).toContain('Adding as Ada')
      expect(shown(screen, 'native-group-link-error')).toBe(false)
    }
    finally {
      reply.resolve()
      screen.unmount()
    }
  }, 45_000)

  for (const first of ['cancellation', 'invitation']) {
    test(`opening a group while cancelling the previous one keeps the invitation when ${first} finishes first`, async () => {
      const nextCode = 'groupfixture0000000000bc'
      const cancel = Promise.withResolvers<void>()
      const invite = Promise.withResolvers<void>()
      let cancelling = false
      let opening = false
      const screen = mountNativeScreen(await screens(), 'Place', {
        appURL: origin,
        apiBase: origin,
        params: { slug, group: code },
        sessionTokenKey: sessionKey,
        secureStorage: { [sessionKey]: 'group-host-fixture', 'tipami.visitor': 'grouphostfixture' },
        async api(path) {
          if (path.endsWith('/menu'))
            return menu
          if (path === `/api/businesses/${slug}`)
            return detail
          if (path.startsWith(`/api/groups/${code}?`))
            return { data: view({ viewer: 'Ada', ada: 1, ben: 0 }) }
          if (path === `/api/groups/${code}/status`) {
            cancelling = true
            await cancel.promise
            return { data: view({ viewer: 'Ada', status: 'cancelled', ada: 1, ben: 0 }) }
          }
          if (path.startsWith(`/api/groups/${nextCode}?`)) {
            opening = true
            await invite.promise
            return { data: { ...view({ viewer: 'Ben', ada: 1, ben: 0 }), code: nextCode, hostName: 'Clara' } }
          }
          return { data: [] }
        },
      })
      try {
        await screen.waitFor(() => shown(screen, 'native-group-banner'), 'the host group loaded')
        screen.press(screen.byTestID('native-group-cancel')!)
        await screen.waitFor(() => cancelling, 'the host cancellation started')
        screen.newParams({ slug, group: nextCode })
        await screen.waitFor(() => opening, 'the new invitation started')
        if (first === 'cancellation') {
          cancel.resolve()
          await screen.waitFor(() => !shown(screen, 'native-group-banner'), 'the previous group closed')
        }
        invite.resolve()
        await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the invitation asks for a guest name')
        cancel.resolve()
        await screen.settle()
        expect(shown(screen, 'native-group-sheet')).toBe(true)
        expect(screen.texts()).toContain("You're adding to Clara's group order.")
        screen.press(screen.byTestID('native-group-submit')!)
        await screen.waitFor(() => screen.texts().includes('Add your name so the others know whose order this is.'), 'the old host name was cleared')
      }
      finally {
        invite.resolve()
        cancel.resolve()
        screen.unmount()
      }
    }, 45_000)
  }

  test('a second group invitation asks for a name and survives the first group’s delayed response', async () => {
    const nextCode = 'groupfixture0000000000bc'
    const stale = Promise.withResolvers<void>()
    let oldReadPending = false
    let reads = 0
    let joined: unknown
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug, group: code },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'group-switch-fixture', 'tipami.visitor': 'groupswitchfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      async api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path.startsWith(`/api/groups/${code}?`)) {
          if (++reads === 1)
            return { data: view({ viewer: 'Ben', ada: 1, ben: 1, myName: 'Ben' }) }
          oldReadPending = true
          await stale.promise
          return status(404)
        }
        if (path.startsWith(`/api/groups/${nextCode}?`)) {
          const next = view({ viewer: 'Ben', ada: 1, ben: 0 })
          return { data: { ...next, code: nextCode, hostName: 'Clara', members: next.members.map(member => ({ ...member, name: 'Clara' })) } }
        }
        if (path === `/api/groups/${nextCode}/lines`) {
          joined = JSON.parse(String(request.body))
          const next = view({ viewer: 'Ben', ada: 1, ben: 1, myName: 'Benny' })
          return { data: { ...next, code: nextCode, hostName: 'Clara' } }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => shown(screen, 'native-group-guest-bar'), 'the guest is in Ada’s group')
      screen.appear()
      await screen.waitFor(() => oldReadPending, 'the first group refresh is pending')
      screen.newParams({ slug, group: nextCode })
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the second host’s invitation asks the guest to join')
      expect(screen.texts()).toContain('You\'re adding to Clara\'s group order.')
      stale.resolve()
      await screen.settle()
      expect(shown(screen, 'native-group-sheet')).toBe(true)
      expect(screen.texts()).toContain('You\'re adding to Clara\'s group order.')
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => screen.texts().includes('Add your name so the others know whose order this is.'), 'a name must be supplied for the new group')
      screen.type(screen.byTestID('native-group-name')!, 'Benny')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => Boolean(joined), 'the guest’s basket follows them into the new group')
      expect(joined).toEqual({ name: 'Benny', lines: [{ productId: 1, quantity: 1, modifierIds: [], notes: '' }] })
      const host = { secureStorage: { get: (key: string) => screen.secureStorage[key] ?? null } }
      const saved = await nativeCheckout(createNativeApi(host, origin), host, slug).read()
      expect(saved.group).toEqual({ code: nextCode, name: 'Benny' })
      expect(saved.basket.map(line => line.quantity)).toEqual([1])
    }
    finally {
      stale.resolve()
      screen.unmount()
    }
  }, 45_000)

  test('native catalog requests bypass local HTTP cache and Home keeps offline Retry outside the scrolling catalog', async () => {
    const seen: RequestInit[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init ?? {})
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    try {
      const api = createNativeApi({ snapshots: { get: () => 'de' } }, 'https://tipami.test')
      await api.browseBusinesses('lat=34.0195&lng=-118.4912&limit=80')
      expect(seen).toHaveLength(1)
      expect(seen[0].cache).toBe('no-store')
      expect((seen[0].headers as Record<string, string>)['Accept-Language']).toBe('de')
    }
    finally {
      globalThis.fetch = originalFetch
    }

    // A Retry inside the catalog's ScrollView scrolls away with the empty
    // catalog it is offered for; it stays above it, where it can be reached.
    const { code: home } = await compileNativeBundle({
      screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
      initialScreen: 'Home',
      root: process.cwd(),
    })
    const screen = mountNativeScreen(home, 'Home', { platform: 'ios', api: () => status(503, {}) })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-home-retry')), 'a failed catalog offers Retry')
      const scroll = screen.byTestID('native-home-scroll')
      expect(scroll).toBeTruthy()
      expect(contains(scroll!, screen.byTestID('native-home-retry')!)).toBe(false)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a new pickup replaces the previously tracked receipt when the same checkout screen returns', async () => {
    const compiled = await compileNativeBundle({
      screens: { Checkout: join(process.cwd(), 'resources/native/Checkout.stx') },
      initialScreen: 'Checkout',
      root: process.cwd(),
    })
    const origin = 'https://tipami.test'
    let stored: Record<string, string> = { 'tipami.visitor': 'mobilecheckoutfixture1' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    const buyer = await api.bindSession()
    const receipt = { orderId: 21, trackingToken: 'previous-pickup', fulfilment: 'pickup', currency: 'eur', pricing: { totalCents: 759 } }
    const placementKey = 'c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f'
    stored[`tipami.checkout:${origin}:${buyer.scope}:a-shop`] = JSON.stringify({
      basket: [], placement: null, attempt: { placementKey, orderId: 21, trackingToken: receipt.trackingToken },
    })
    const requests: string[] = []
    const screen = mountNativeScreen(compiled.code, 'Checkout', {
      appURL: origin, apiBase: origin, params: { slug: 'a-shop' }, secureStorage: stored,
      api(path) {
        requests.push(path)
        if (path === '/api/checkout/attempts/' + placementKey)
          return { data: { state: 'succeeded', receipt, failure: null } }
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Soup Shop', offersPickup: true, currency: 'eur', market: 'DE' } } }
        return { data: [] }
      },
    })
    stored = screen.secureStorage
    try {
      await screen.waitFor(() => screen.texts().includes('Track order'), 'the earlier receipt opens')
      screen.disappear()
      const checkout = nativeCheckout(api, { secureStorage }, 'a-shop')
      await checkout.acknowledgeTrackedReceipt(receipt.trackingToken)
      screen.appear()
      await screen.settle()
      expect(screen.texts()).toContain('Track order')
      screen.disappear()
      await checkout.saveBasket([{ productId: 3, key: 'soup', name: 'Lentil soup', quantity: 1, unitCents: 950, notes: '', labels: [], modifierIds: [] }])
      screen.appear()
      await screen.waitFor(() => isNativeVisible(screen, 'native-checkout-fulfilment-pickup'), 'the fresh pickup replaces the old receipt')
      expect(screen.texts()).not.toContain('Track order')
      expect(requests).not.toContain('/api/orders')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a Dutch pickup receipt can retry tracking after a session error or leaving the receipt', async () => {
    const compiled = await compileNativeBundle({
      screens: { Checkout: join(process.cwd(), 'resources/native/Checkout.stx') },
      initialScreen: 'Checkout',
      root: process.cwd(),
    })
    const origin = 'https://tipami.test'
    const stored: Record<string, string> = { 'tipami.visitor': 'mobilecheckoutfixture1' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('established-buyer-token')
    const buyer = await api.bindSession()
    const receipt = { orderId: 77, trackingToken: 'nl-pickup-receipt-token', fulfilment: 'pickup', currency: 'eur', pricing: { totalCents: 759 } }
    const placementKey = 'c3d4e5f6-a7b8-4c9d-8e0f-2a3b4c5d6e7f'
    stored[`tipami.checkout:${origin}:${buyer.scope}:a-shop`] = JSON.stringify({
      basket: [],
      placement: null,
      attempt: { placementKey, orderId: 77, trackingToken: receipt.trackingToken },
    })

    let orderSubmissions = 0
    let failNextSessionRead = false
    const holdSessionRead = () => ({ started: false, token: Promise.withResolvers<string | null>() })
    const abandoned = holdSessionRead()
    const retry = holdSessionRead()
    let nextSessionRead: ReturnType<typeof holdSessionRead> | undefined
    const screen = mountNativeScreen(compiled.code, 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      snapshots: { 'tipami-language': 'nl' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get') {
          const key = String(args[0])
          if (failNextSessionRead && key === `tipami.session:${origin}`) {
            failNextSessionRead = false
            return ''
          }
          if (nextSessionRead && key === `tipami.session:${origin}`) {
            const pending = nextSessionRead
            nextSessionRead = undefined
            pending.started = true
            return pending.token.promise
          }
          return secureStorage.get(key)
        }
      },
      api(path, request) {
        if (path === '/api/orders' && request.method === 'POST')
          orderSubmissions++
        if (path === `/api/checkout/attempts/${placementKey}`)
          return { data: { state: 'succeeded', receipt, failure: null } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-checkout-track-order')) && screen.texts().includes('Bestelling volgen'), 'Dutch pickup receipt shows Track order')

      failNextSessionRead = true
      screen.press(screen.byTestID('native-checkout-track-order')!)
      await screen.waitFor(
        () => screen.texts().includes('De bestelstatus kon niet worden geladen.'),
        'failed tracking handoff reports a Dutch error',
      )
      expect(Boolean(screen.byTestID('native-checkout-track-order')?.props.disabled)).toBe(false)
      expect(screen.opened).toEqual([])

      nextSessionRead = abandoned
      screen.press(screen.byTestID('native-checkout-track-order')!)
      await screen.waitFor(() => abandoned.started, 'the original session check is pending')
      screen.disappear()
      screen.appear()
      await screen.waitFor(() => screen.byTestID('native-checkout-track-order')?.props.disabled === false, 'returning to the receipt enables tracking again')

      nextSessionRead = retry
      screen.press(screen.byTestID('native-checkout-track-order')!)
      await screen.waitFor(() => retry.started, 'the new session check is pending')
      abandoned.token.resolve(secureStorage.get(`tipami.session:${origin}`))
      await screen.settle()
      expect(screen.opened).toEqual([])
      expect(screen.byTestID('native-checkout-track-order')?.props.disabled).toBe(true)

      retry.token.resolve(secureStorage.get(`tipami.session:${origin}`))
      await screen.waitFor(
        () => screen.opened.includes('/track?code=nl-pickup-receipt-token&checkout=1'),
        'retrying Track order opens the exact pickup tracking screen',
      )
      expect(screen.opened).toEqual(['/track?code=nl-pickup-receipt-token&checkout=1'])
      expect(screen.texts()).not.toContain('De bestelstatus kon niet worden geladen.')

      // A bridge acknowledgement alone can leave the same receipt visible.
      await screen.settle()
      expect(screen.byTestID('native-checkout-track-order')?.props.disabled).toBe(true)
      await screen.waitFor(
        () => screen.texts().includes('De bestelstatus is niet geopend. Tik opnieuw op Bestelling volgen.'),
        'the receipt offers a retry when navigation returns without a screen change',
        15_000,
      )
      expect(screen.byTestID('native-checkout-track-order')?.props.disabled).toBe(false)
      expect(screen.opened).toHaveLength(1)
      screen.press(screen.byTestID('native-checkout-track-order')!)
      await screen.waitFor(() => screen.opened.length === 2, 'retry opens tracking for the same receipt')
      screen.disappear()
      screen.appear()
      await screen.settle()
      expect(screen.opened[1]).toBe(screen.opened[0])
      expect(orderSubmissions).toBe(0)
      expect(screen.byTestID('native-checkout-track-order')?.props.disabled).toBe(false)
      expect(screen.texts()).not.toContain('De bestelstatus is niet geopend. Tik opnieuw op Bestelling volgen.')
    }
    finally {
      abandoned.token.resolve(null)
      retry.token.resolve(null)
      screen.unmount()
    }
  }, 45_000)
})
