import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeNode } from '@stacksjs/stx/native/testing'
import type { GroupCardProvider } from '../../app/Actions/Order/group-split'
import { beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { config } from '@stacksjs/config'
import { route } from '@stacksjs/router'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { findCancellation } from '../../app/Actions/Order/cancel'
import { enableGroupSplitPay, markGroupSharePaid, myGroupCheckout, nativeGroupCardSetup, nativeGroupSharePayment, prepareGroupCard } from '../../app/Actions/Order/group-split'
import { placePaidGroupOrder } from '../../app/Actions/Order/place'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { readNativeGroupSharePayment, readNativePayment, signNativePayment } from '../../app/Actions/Payment/native-handoff'
import { acknowledgeNativeBrowserGroup, rememberNativePaymentReturn, restoreNativeBrowserCheckout } from '../../resources/lib/native-payment-return'
import { assertDatabaseCount, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

beforeAll(async () => {
  await import('../../routes/api')
})

const CSRF = 'native-group-split-csrf'
const HOST = { visitorToken: 'webhostsplit000000000001', userId: null }
const INSTALLED = { visitorToken: 'installeddiner0000000001', userId: null }
const STRANGER = { visitorToken: 'strangerdiner00000000001', userId: null }

function headers(visitor: string) {
  return {
    'content-type': 'application/json',
    'x-visitor': visitor,
    'x-csrf-token': CSRF,
    'cookie': `X-CSRF-Token=${CSRF}`,
  }
}

async function read(response: Response): Promise<{ status: number, body: any }> {
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function post(path: string, body: unknown, visitor?: string) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: visitor ? headers(visitor) : { 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}` },
    body: JSON.stringify(body ?? {}),
  })))
}

async function get(path: string, visitor?: string) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    headers: visitor ? { 'x-visitor': visitor } : {},
  })))
}

function germanShop() {
  const [marketId] = database.seed('markets', [factory.market({
    slug: 'wuppertal',
    currency: 'eur',
    default_tax_rate: 7,
    tax_mode: 'inclusive',
    is_active: 1,
  })])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'bistro-wuppertal',
    name: 'Bistro Wuppertal',
    is_partner: 1,
    offers_pickup: 1,
    offers_delivery: 1,
    market_id: marketId,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [pasta, soup] = database.seed('products', [
    factory.product({ name: 'Trüffel Pasta', price: 1400, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'Tomatensuppe', price: 900, business_id: businessId, category_id: categoryId }),
  ])
  return { pasta: pasta!, soup: soup! }
}

describe('mixed web and installed split group checkout (#293)', () => {
  test('preserves joining diner identity across browser handoff, handles cancel/restart, VAT/fees, host-only placement, one ticket, and refunds per payer', async () => {
    const { pasta, soup } = germanShop()
    const stripeConfig = ((config.payment as Record<string, any>).stripe ??= {})
    const previousPublishable = stripeConfig.publishableKey
    const previousSecret = stripeConfig.secretKey
    stripeConfig.publishableKey = 'pk_test_native_group_split_fixture'
    stripeConfig.secretKey = 'sk_test_native_group_split_fixture'

    try {
      // 1. Web host starts group and adds dish; installed diner joins via invitation and adds dish.
      const started = await post('/groups', { businessSlug: 'bistro-wuppertal', name: 'Clara' }, HOST.visitorToken)
      expect(started.status).toBe(201)
      const code = started.body.data.code as string

      expect((await post(`/groups/${code}/lines`, { name: 'Clara', lines: [{ productId: pasta, quantity: 1 }] }, HOST.visitorToken)).status).toBe(200)
      expect((await post(`/groups/${code}/lines`, { name: 'Lukas', lines: [{ productId: soup, quantity: 1 }] }, INSTALLED.visitorToken)).status).toBe(200)

      // 2. Web host locks separate payments with fees + inclusive German VAT.
      const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup', storeTipCents: 200 })
      if (!split.ok)
        throw new Error(split.reason)
      expect(split.summary.currency).toBe('eur')
      expect(split.summary.shares).toHaveLength(2)

      const dinerBill = await myGroupCheckout(code, INSTALLED)
      if (!dinerBill.ok)
        throw new Error(dinerBill.reason)
      expect(dinerBill.data.isHost).toBe(false)
      expect(dinerBill.data.inclusiveTax).toBe(true)
      expect(dinerBill.data.includedTaxCents).toBeGreaterThan(0)
      expect(dinerBill.data.share!.feeShareCents).toBeGreaterThan(0)
      expect(dinerBill.data.share!.tipShareCents).toBeGreaterThan(0)
      expect(dinerBill.data.share!.taxShareCents).toBe(0) // Inclusive VAT is never charged twice.
      expect(dinerBill.data.trackingToken).toBeNull()

      // 3. Scoped native payment grant: stranger refused; joining diner gets HMAC-signed grant bound to their customerId.
      expect((await post(`/groups/${code}/split/native`, {}, STRANGER.visitorToken)).status).toBe(404)
      const handoff = await post(`/groups/${code}/split/native`, {}, INSTALLED.visitorToken)
      expect(handoff.status).toBe(200)
      expect(handoff.body.data.state).toBe('payment')
      const path = String(handoff.body.data.path)
      expect(path).toMatch(/^\/payment\/native#[\w-]+\.[\w-]{43}$/)

      const token = path.split('#')[1]!
      // Strict grant separation: a group-share token is never accepted as an order token.
      expect(readNativePayment(token)).toBeNull()
      const grant = readNativeGroupSharePayment(token)
      expect(grant).not.toBeNull()
      expect(grant!.groupCode).toBe(code)
      expect(grant!.shareUuid).toBe(dinerBill.data.share!.uuid)
      const [payloadPart, sigPart] = token.split('.') as [string, string]
      const tampered = `${payloadPart}.${sigPart[0] === 'A' ? 'B' : 'A'}${sigPart.slice(1)}`
      expect(readNativeGroupSharePayment(tampered)).toBeNull()

      // 4. Browser handoff has NO cookies or session headers: identity comes strictly from the signed grant.
      let intentSeq = 0
      const intents = new Map<string, { status: string, amount: number, currency: string, metadata: { groupOrderId: string, groupShareUuid: string } }>()
      const provider: GroupCardProvider = async (req) => {
        const id = req.intentId ?? `pi_native_split_${++intentSeq}`
        const existing = intents.get(id) ?? { status: 'requires_payment_method', amount: req.amount, currency: req.currency, metadata: req.metadata }
        if (req.cancel && existing.status === 'requires_payment_method')
          existing.status = 'canceled'
        intents.set(id, existing)
        return {
          id,
          status: existing.status,
          livemode: false,
          amount: existing.amount,
          amountReceived: existing.status === 'succeeded' ? existing.amount : 0,
          currency: existing.currency,
          metadata: existing.metadata,
          clientSecret: `${id}_secret_fixture`,
        }
      }

      const firstSetup = await nativeGroupCardSetup(grant!, provider)
      expect(firstSetup).toMatchObject({
        configured: true,
        publishableKey: 'pk_test_native_group_split_fixture',
        clientSecret: 'pi_native_split_1_secret_fixture',
        amountCents: dinerBill.data.share!.amountCents,
        currency: 'eur',
      })
      // Diner's bill now reflects an active bound card setup (can cancel or resume after restart).
      const afterCard = await myGroupCheckout(code, INSTALLED)
      expect(afterCard.ok && afterCard.data.hasCard).toBe(true)

      // 5. Payment cancellation: cancels unconfirmed intent, rotates share UUID, and invalidates the old browser grant.
      const canceled = await prepareGroupCard(code, dinerBill.data.share!.uuid, INSTALLED, provider, 'cancel')
      expect(canceled).toMatchObject({ ok: true, state: 'canceled' })
      expect(intents.get('pi_native_split_1')?.status).toBe('canceled')
      expect(await nativeGroupCardSetup(grant!, provider)).toBeNull()

      // 6. Fresh payment attempt after cancellation + simulated restart before browser /confirm arrives.
      const secondHandoff = await nativeGroupSharePayment(code, INSTALLED, provider)
      expect(secondHandoff?.state).toBe('payment')
      const freshGrant = (secondHandoff as { state: 'payment', grant: NonNullable<typeof grant> }).grant
      expect(freshGrant.shareUuid).not.toBe(grant!.shareUuid)
      const secondSetup = await nativeGroupCardSetup(freshGrant, provider)
      expect(secondSetup).toMatchObject({ configured: true, clientSecret: 'pi_native_split_2_secret_fixture' })

      // Card succeeds at Stripe, then the app restarts before /payment/native/confirm completes.
      intents.get('pi_native_split_2')!.status = 'succeeded'
      // Reconciling via nativeGroupSharePayment recovers the paid state with zero duplicate intents!
      const recovered = await nativeGroupSharePayment(code, INSTALLED, provider)
      expect(recovered).toEqual({ state: 'complete' })
      expect(intents.size).toBe(2)

      // Verify paid share receipt for installed diner; guest still cannot place the order!
      const paidGuest = await myGroupCheckout(code, INSTALLED)
      expect(paidGuest.ok && paidGuest.data.share?.status).toBe('paid')
      expect(paidGuest.ok && paidGuest.data.receipt?.amountCents).toBe(dinerBill.data.share!.amountCents)
      expect(await placePaidGroupOrder(code, INSTALLED)).toMatchObject({ ok: false })
      expect(await placePaidGroupOrder(code, HOST)).toMatchObject({ ok: false }) // Host has not paid yet.

      // 7. Web host pays their own share, then host places ONE single kitchen ticket.
      const hostBill = await myGroupCheckout(code, HOST)
      if (!hostBill.ok)
        throw new Error(hostBill.reason)
      const hostShare = hostBill.data.share!
      const hostCard = await prepareGroupCard(code, hostShare.uuid, HOST, provider)
      expect(hostCard).toMatchObject({ ok: true, state: 'ready', intentId: 'pi_native_split_3' })
      intents.get('pi_native_split_3')!.status = 'succeeded'
      const verifyIntent = async (id: string) => {
        const entry = intents.get(id)
        if (!entry)
          return null
        return { id, status: entry.status, livemode: false, amount: entry.amount, amountReceived: entry.status === 'succeeded' ? entry.amount : 0, currency: entry.currency, metadata: entry.metadata }
      }
      const hostPaid = await markGroupSharePaid(code, hostShare.uuid, 'pi_native_split_3', HOST, verifyIntent)
      expect(hostPaid.ok).toBe(true)

      // Guest still cannot place even after all shares are paid!
      expect(await placePaidGroupOrder(code, INSTALLED, verifyIntent)).toMatchObject({ ok: false })
      const placed = await placePaidGroupOrder(code, HOST, verifyIntent)
      expect(placed.ok).toBe(true)
      if (!placed.ok)
        throw new Error(placed.reason)
      assertDatabaseCount('orders', 1)

      // Host receives tracking token; installed guest does NOT.
      const hostAfterPlace = await myGroupCheckout(code, HOST)
      const guestAfterPlace = await myGroupCheckout(code, INSTALLED)
      expect(hostAfterPlace.ok && hostAfterPlace.data.trackingToken).toBe(placed.trackingToken)
      expect(guestAfterPlace.ok && guestAfterPlace.data.trackingToken).toBeNull()
      expect(guestAfterPlace.ok && guestAfterPlace.data.status).toBe('ordered')

      // 8. Cancelling the single kitchen ticket refunds BOTH payers (web host + installed diner).
      const orderRow = database.connection().query<{ id: number }, [string]>('SELECT id FROM orders WHERE tracking_token = ?').get(placed.trackingToken)!
      expect((await advanceOrder(orderRow.id, 'CANCELLED')).ok).toBe(true)
      const cancellation = await findCancellation('order_id', orderRow.id)
      expect(cancellation).toBeTruthy()
      const refundedIntents: Array<{ intent: string, amount: number }> = []
      await reconcileOrderCancellation(cancellation!.id, 0, async () => ({
        intent: async (id: string) => {
          const entry = intents.get(id)!
          return {
            id,
            amount: entry.amount,
            amount_received: entry.amount,
            currency: entry.currency,
            livemode: false,
            metadata: entry.metadata,
            status: 'succeeded',
            transfer_data: null,
            latest_charge: null,
            application_fee_amount: null,
          }
        },
        cancel: async () => { throw new Error('Captured intents are refunded, not cancelled') },
        refunds: async () => [],
        refund: async (intent, amount, cancellationId) => {
          refundedIntents.push({ intent: intent.id, amount })
          return {
            id: `re_${intent.id}`,
            payment_intent: intent.id,
            status: 'succeeded',
            amount,
            currency: intent.currency,
            metadata: { tipamiCancellationId: cancellationId },
          }
        },
      }))
      expect(refundedIntents).toHaveLength(2)
      expect(refundedIntents).toContainEqual({ intent: 'pi_native_split_2', amount: dinerBill.data.share!.amountCents })
      expect(refundedIntents).toContainEqual({ intent: 'pi_native_split_3', amount: hostShare.amountCents })

      for (const viewer of [HOST, INSTALLED]) {
        const afterRefund = await myGroupCheckout(code, viewer)
        expect(afterRefund.ok).toBe(true)
        if (afterRefund.ok) {
          expect(afterRefund.data.status).toBe('cancelled')
          expect(afterRefund.data.receipt?.refundedCents).toBe(afterRefund.data.share!.amountCents)
          expect(afterRefund.data.diners.every(diner => diner.status === 'refunded')).toBe(true)
        }
      }
    }
    finally {
      stripeConfig.publishableKey = previousPublishable
      stripeConfig.secretKey = previousSecret
    }
  })

  test('Android restores a verified group split payment after cold start and stops after acknowledgement', async () => {
    const origin = 'https://tipami.example.invalid'
    const code = 'groupsplitandroid000000001'
    const values = new Map<string, string>()
    const opened: string[] = []
    const reads: string[] = []
    let state = 'payment'
    const buyer = {
      scope: 'guest:android-diner',
      current: async () => true,
      async send(path: string, method?: string) {
        reads.push(`${method} ${path}`)
        return { ok: true, status: 200, body: { data: { state } } }
      },
    }
    const host = {
      platform: 'android',
      crypto: { randomUUID: async () => '70be8a2e-d2bf-4b2a-a409-2bb088c81116' },
      secureStorage: { get: (key: string) => values.get(key), set: (key: string, value: string) => values.set(key, value) },
      navigation: { open: (path: string) => { opened.push(path); return path } },
    } as unknown as NativeCraft
    const api = { origin, bindExistingSession: async () => buyer }
    await rememberNativePaymentReturn(origin, host, buyer, `/group/${code}`)

    async function launch() {
      const dispose = restoreNativeBrowserCheckout(host, api)
      await Bun.sleep(0)
      dispose()
    }

    await launch()
    expect(opened).toEqual([])
    state = 'complete'
    await launch()
    expect(opened).toEqual([`/group/${code}`])
    await acknowledgeNativeBrowserGroup(origin, host, buyer, code)
    await launch()
    expect(opened).toEqual([`/group/${code}`])
    expect(reads).toEqual([`POST /api/groups/${code}/split/native`, `POST /api/groups/${code}/split/native`])
  })
})

describe('native Place, GroupBill, PaymentReturn, and Checkout screens for split bills (en, de, nl)', () => {
  const origin = 'https://tipami.example.invalid'
  const sessionKey = `tipami.session:${origin}`
  const code = 'groupsplitnative0000000001'
  let compiled: Promise<string> | undefined

  function bundleCode() {
    compiled ??= compileNativeBundle({
      screens: {
        Place: join(process.cwd(), 'resources/native/Place.stx'),
        GroupBill: join(process.cwd(), 'resources/native/GroupBill.stx'),
        PaymentReturn: join(process.cwd(), 'resources/native/PaymentReturn.stx'),
        Checkout: join(process.cwd(), 'resources/native/Checkout.stx'),
      },
      initialScreen: 'GroupBill',
      root: process.cwd(),
      minify: true,
    }).then(out => out.code)
    return compiled
  }

  function hiddenWithin(screen: ReturnType<typeof mountNativeScreen>, target: NativeNode): boolean {
    for (let current: NativeNode | undefined = target; current; current = screen.all().find(parent => parent.children.includes(current!))) {
      if (current.style.display === 'none')
        return true
    }
    return false
  }

  function shown(screen: ReturnType<typeof mountNativeScreen>, id: string): boolean {
    const node = screen.byTestID(id)
    return Boolean(node && !hiddenWithin(screen, node))
  }

  test.each([
    {
      locale: 'en',
      splitBanner: 'The basket is locked for separate payments.',
      viewBill: 'View bill',
      myBill: 'Your share',
      fees: 'Fees',
      vat: 'Tax included',
      payShare: 'Pay my share',
      stopCard: 'Cancel card setup',
      paid: 'Paid',
      refunded: 'Refunded',
      browserPrefix: '/payment/native?',
    },
    {
      locale: 'de',
      splitBanner: 'Der Warenkorb ist für getrennte Zahlungen gesperrt.',
      viewBill: 'Rechnung ansehen',
      myBill: 'Dein Anteil',
      fees: 'Gebühren',
      vat: 'Enthaltene Steuer',
      payShare: 'Meinen Anteil zahlen',
      stopCard: 'Karteneingabe abbrechen',
      paid: 'Bezahlt',
      refunded: 'Erstattet',
      browserPrefix: '/de/payment/native?',
    },
    {
      locale: 'nl',
      splitBanner: 'Het mandje staat vast voor aparte betalingen.',
      viewBill: 'Rekening bekijken',
      myBill: 'Jouw deel',
      fees: 'Kosten',
      vat: 'Inclusief belasting',
      payShare: 'Mijn deel betalen',
      stopCard: 'Kaartinvoer annuleren',
      paid: 'Betaald',
      refunded: 'Terugbetaald',
      browserPrefix: '/nl/payment/native?',
    },
  ])('renders localized split banner, private bill with fees/VAT, browser handoff, cancel, return, and refund in $locale', async (copy) => {
    const slug = 'bistro-wuppertal'
    const menu = {
      data: {
        business: { id: 1, slug, name: 'Bistro Wuppertal', currency: 'eur', market: 'wuppertal', isPartner: true, offersPickup: true, offersDelivery: true, offersDineIn: false, ordersPaused: false },
        sections: [{ id: 1, name: 'Mains', items: [{ id: 10, name: 'Tomatensuppe', priceCents: 900, availableAtMenuTime: true, modifierGroups: [] }] }],
      },
    }
    const detail = {
      data: {
        business: { id: 1, slug, name: 'Bistro Wuppertal', is_partner: 1 },
        currency: 'eur',
        ordersPaused: false,
      },
    }
    const lockedGroup = {
      data: {
        code,
        status: 'locked',
        hostName: 'Clara',
        isHost: false,
        split: true,
        splitAvailable: true,
        myName: 'Lukas',
        business: { slug, name: 'Bistro Wuppertal', currency: 'eur' },
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        members: [
          { name: 'Clara', mine: false, host: true, subtotalCents: 1400, lines: [{ id: 1, productId: 9, name: 'Trüffel Pasta', quantity: 1, modifierIds: [], labels: [], notes: '', unitCents: 1400, lineCents: 1400 }] },
          { name: 'Lukas', mine: true, host: false, subtotalCents: 900, lines: [{ id: 2, productId: 10, name: 'Tomatensuppe', quantity: 1, modifierIds: [], labels: [], notes: '', unitCents: 900, lineCents: 900 }] },
        ],
        memberCount: 2,
        lineCount: 2,
        subtotalCents: 2300,
        trackingToken: null,
      },
    }

    const storage: Record<string, string> = {
      [sessionKey]: 'token:diner-session',
      'tipami.visitor': 'dinervisitor000000000001',
    }
    const place = mountNativeScreen(await bundleCode(), 'Place', {
      appURL: origin,
      apiBase: origin,
      routeURL: `tipami://places/${slug}?group=${code}`,
      params: { slug, group: code },
      snapshots: { 'tipami-language': copy.locale },
      capabilities: ['browser', 'crypto'],
      secureStorage: storage,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return place.secureStorage[String(args[0])] ?? null
      },
      async api(path) {
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path.startsWith(`/api/groups/${code}?`))
          return lockedGroup
        return { data: [] }
      },
    })
    try {
      await place.waitFor(() => shown(place, 'native-group-bill-open'), 'View bill button appears for locked split group')
      expect(place.byTestID('native-group-banner-text')?.children.join('')).toBe(copy.splitBanner)
      expect(place.texts()).toContain(copy.viewBill)
      expect(shown(place, 'native-review-checkout')).toBe(false)
      place.press(place.byTestID('native-group-bill-open')!)
      await place.waitFor(() => place.opened.includes(`/group/${code}`), 'tapping View bill navigates to GroupBill')
    }
    finally {
      place.unmount()
    }

    // Mount GroupBill, verify fees/VAT, browser handoff, card cancel, PaymentReturn isolation, and refund display.
    let shareStatus: 'pending' | 'paid' | 'refunded' = 'pending'
    let groupStatus: 'locked' | 'ordered' | 'cancelled' = 'locked'
    let hasCard = false
    let shareUuid = '11111111-2222-4333-8444-555555555555'
    let nativeState: 'payment' | 'complete' = 'payment'
    const browserUrls: string[] = []
    const cardCancelCalls: string[] = []
    const uuid = '60be8a2e-d2bf-4b2a-a409-2bb088c81116'
    const token = signNativePayment({ kind: 'group_share', groupCode: code, shareUuid, customerId: 42 })!

    const billScreen = mountNativeScreen(await bundleCode(), 'GroupBill', {
      appURL: origin,
      apiBase: origin,
      params: { code },
      snapshots: { 'tipami-language': copy.locale },
      capabilities: ['browser', 'crypto'],
      secureStorage: storage,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return billScreen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return uuid
        if (module === 'Browser' && method === 'open') {
          browserUrls.push(String(args[0]))
          if (browserUrls.length === 1) {
            // First attempt: diner closes browser mid-payment (card intent is bound, unpaid).
            hasCard = true
            return { cancelled: true }
          }
          // Second attempt: diner completes payment in browser.
          shareStatus = 'paid'
          nativeState = 'complete'
          return { cancelled: false }
        }
      },
      async api(path, init) {
        if (path === `/api/groups/${code}/split/mine`) {
          return {
            data: {
              isHost: false,
              businessSlug: slug,
              status: groupStatus,
              trackingToken: null,
              hasCard,
              canReopen: false,
              businessName: 'Bistro Wuppertal',
              fulfilment: 'pickup',
              scheduledFor: null,
              timeZone: 'Europe/Berlin',
              inclusiveTax: true,
              items: [{ productId: 10, name: 'Tomatensuppe', quantity: 1, unitPriceCents: 900, totalCents: 900 }],
              discountCents: 0,
              includedTaxCents: 59,
              share: {
                id: 1,
                uuid: shareUuid,
                memberName: 'Lukas',
                subtotalCents: 900,
                feeShareCents: 45,
                taxShareCents: 0,
                tipShareCents: 78,
                amountCents: 1023,
                currency: 'eur',
                status: shareStatus,
                paidAt: shareStatus === 'pending' ? null : '2026-12-14T12:00:00.000Z',
              },
              receipt: shareStatus === 'pending'
                ? null
                : {
                    reference: shareUuid,
                    refundedCents: shareStatus === 'refunded' ? 1023 : 0,
                    paidAt: '2026-12-14T12:00:00.000Z',
                    amountCents: 1023,
                    currency: 'eur',
                  },
              diners: [
                { name: 'Clara', mine: false, status: shareStatus === 'refunded' ? 'refunded' : 'paid' },
                { name: 'Lukas', mine: true, status: shareStatus },
              ],
            },
          }
        }
        if (path === `/api/groups/${code}/split/native`)
          return { data: nativeState === 'payment' ? { state: 'payment', path: `/payment/native#${token}` } : { state: 'complete' } }
        if (path.endsWith('/card') && init?.method === 'POST') {
          cardCancelCalls.push(path)
          hasCard = false
          shareUuid = '22222222-3333-4444-8555-666666666666'
          return { data: { configured: false, canceled: true } }
        }
        return { data: [] }
      },
    })

    try {
      await billScreen.waitFor(() => shown(billScreen, 'native-group-bill-pay'), 'GroupBill renders Pay my share')
      const texts = billScreen.texts()
      expect(texts).toContain(copy.myBill)
      expect(texts).toContain(copy.fees)
      expect(texts).toContain(copy.vat)
      expect(shown(billScreen, 'native-group-bill-fees')).toBe(true)
      expect(shown(billScreen, 'native-group-bill-vat')).toBe(true)
      // Guest must NEVER see host-only placement or tracking controls.
      expect(shown(billScreen, 'native-group-bill-place')).toBe(false)
      expect(shown(billScreen, 'native-group-bill-track')).toBe(false)

      // 1st pay click -> opens localized /payment/native?return=<ref>#<token>, diner dismisses -> Cancel card setup appears.
      billScreen.press(billScreen.byTestID('native-group-bill-pay')!)
      await billScreen.waitFor(() => shown(billScreen, 'native-group-bill-cancel-card'), 'Cancel card setup appears after interrupted card entry')
      expect(browserUrls[0]).toContain(copy.browserPrefix)
      expect(browserUrls[0]).toContain(`#${token}`)
      const returnRef = new URL(browserUrls[0]!).searchParams.get('return')!
      expect(returnRef).toMatch(/^[\da-f]{32}$/)

      // Verify PaymentReturn routes back to /group/<code> ONLY for the same buyer.
      const returned = mountNativeScreen(await bundleCode(), 'PaymentReturn', {
        appURL: origin,
        apiBase: origin,
        params: { ref: returnRef },
        secureStorage: { ...billScreen.secureStorage },
      })
      try {
        await returned.waitFor(() => returned.replaced.includes(`/group/${code}`), 'PaymentReturn routes the joining diner back to GroupBill')
      }
      finally {
        returned.unmount()
      }

      const otherBuyer = mountNativeScreen(await bundleCode(), 'PaymentReturn', {
        appURL: origin,
        apiBase: origin,
        params: { ref: returnRef },
        secureStorage: { ...billScreen.secureStorage, [sessionKey]: 'token:different-buyer' },
      })
      try {
        await otherBuyer.waitFor(() => shown(otherBuyer, 'native-payment-return-orders'), 'a different buyer cannot open the diner’s return ref')
        expect(otherBuyer.replaced).toEqual([])
      }
      finally {
        otherBuyer.unmount()
      }

      // Diner cancels card setup, then pays cleanly on the second attempt.
      billScreen.press(billScreen.byTestID('native-group-bill-cancel-card')!)
      await billScreen.waitFor(() => cardCancelCalls.length === 1 && !shown(billScreen, 'native-group-bill-cancel-card'), 'card setup is canceled')

      billScreen.press(billScreen.byTestID('native-group-bill-pay')!)
      await billScreen.waitFor(() => shown(billScreen, 'native-group-bill-receipt'), 'private paid receipt appears after payment')
      expect(billScreen.byTestID('native-group-bill-receipt')?.children.join('')).toContain(copy.paid)

      // Host cancels the placed order and refunds each payer -> receipt updates to Refunded.
      shareStatus = 'refunded'
      groupStatus = 'cancelled'
      billScreen.background()
      billScreen.resume()
      await billScreen.waitFor(() => shown(billScreen, 'native-group-bill-refunded'), 'refunded amount appears on foreground refresh')
      expect(billScreen.byTestID('native-group-bill-receipt')?.children.join('')).toContain(copy.refunded)
      expect(shown(billScreen, 'native-group-bill-track')).toBe(false)
    }
    finally {
      billScreen.unmount()
    }
  }, 45_000)

  test('native Checkout refuses single-payer host checkout while a group is locked for split payments', async () => {
    const slug = 'bistro-wuppertal'
    const checkoutKey = `tipami.checkout:${origin}:session:host-session:${slug}`
    const storage: Record<string, string> = {
      [sessionKey]: 'token:host-session',
      'tipami.visitor': 'hostvisitor0000000000001',
      [checkoutKey]: JSON.stringify({ basket: [], placement: null, receipt: null, group: { code, name: 'Clara' } }),
    }
    const checkoutScreen = mountNativeScreen(await bundleCode(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      secureStorage: storage,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return checkoutScreen.secureStorage[String(args[0])] ?? null
      },
      async api(path) {
        if (path.endsWith('/menu'))
          return { data: { business: { id: 1, slug, name: 'Bistro Wuppertal', currency: 'eur', market: 'wuppertal', offersPickup: true, offersDelivery: true, offersDineIn: false }, sections: [] } }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', timeZone: 'Europe/Berlin', days: [] } }
        if (path.startsWith(`/api/groups/${code}?`))
          return { data: { code, status: 'locked', hostName: 'Clara', isHost: true, split: true, splitAvailable: true, myName: 'Clara', business: { slug, name: 'Bistro Wuppertal', currency: 'eur' }, expiresAt: new Date(Date.now() + 3600_000).toISOString(), members: [], memberCount: 2, lineCount: 2, subtotalCents: 2300, trackingToken: null } }
        return { data: [] }
      },
    })
    try {
      await checkoutScreen.waitFor(
        () => checkoutScreen.texts().some(text => text.includes('split bill')),
        'Checkout reports that a split group must be reopened before paying together',
      )
    }
    finally {
      checkoutScreen.unmount()
    }
  }, 30_000)
})
