import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { createNativeApi, nativeMoney } from '../../resources/functions/native-api'
import { buyerAddition, buyerSchedule, dish, restaurant, slug } from './support/demo-kitchen'
import { openIosDestination } from './support/ios-navigation'
import { signInOnIos } from './support/sign-in'

const email = 'customer@tipami.test'
const empty = 'You have not ordered anything yet.'
const historyPath = '/api/orders/mine'

type History = { visitor: string | null, signedIn: boolean, orders: { id: number, trackingToken: string, totalCents: number }[] }

export async function prepareBuyerSessionJourney(database: Database, origin: string) {
  function fixtureClient(visitor = crypto.randomUUID().replaceAll('-', '')) {
    const storage = new Map([['tipami.visitor', visitor]])
    return createNativeApi({
      secureStorage: { get: key => storage.get(key), set: (key, value) => { storage.set(key, value) } },
    }, origin)
  }

  const guestInvitation = await fixtureClient().send('/api/referrals/code', 'POST', { currency: 'eur' })
  assert.equal(guestInvitation.status, 403, 'A guest cannot issue a referral code')

  const { pancakes, salmon, unitCents } = await buyerAddition(origin)
  const more = 'native-track-change-more-' + pancakes.id
  const extra = 'native-dish-option-' + salmon.id
  let quotedTotal: number | undefined
  let confirmed = 0
  const history: History[] = []
  let original: { orderId: number, trackingToken: string, visitor: string } | undefined
  let guestBeforeRelaunch: History | undefined
  let guestAfterRelaunch: History | undefined
  let accountHistory: History | undefined
  let newGuest: History | undefined
  let holdNext = false
  let heldHistory: History | undefined
  let releaseOld: (() => void) | undefined
  let oldResponseReleased = false

  function containsFixture(read: History | undefined) {
    const receipt = original
    return Boolean(receipt && read?.orders.some(row => row.id === receipt.orderId && row.trackingToken === receipt.trackingToken))
  }

  async function createReceipt() {
    const initial = history.find(row => !row.signedIn && row.visitor && !row.orders.length)
    assert(initial?.visitor, 'Discover must start from an installed guest’s empty Orders tab')
    const api = fixtureClient(initial.visitor)
    const schedule = await buyerSchedule(origin)
    const menu = await api.send(`/api/businesses/${slug}/menu`)
    assert(menu.ok)
    const item = menu.body?.data?.sections.flatMap((section: { items: { id: number, name: string }[] }) => section.items)
      .find((row: { name: string }) => row.name === dish) as { id: number } | undefined
    assert(item, 'The pickup fixture requires its menu item')
    const draft = {
      businessSlug: slug,
      fulfilment: 'pickup',
      lines: [{ productId: item.id, quantity: 1 }],
      scheduledFor: schedule.slot,
      placementKey: crypto.randomUUID(),
    }
    const quote = await api.send('/api/orders/quote', 'POST', draft)
    assert(quote.ok && Number.isSafeInteger(quote.body?.data?.totalCents))
    const placed = await api.send('/api/orders', 'POST', { ...draft, expectedTotalCents: quote.body.data.totalCents })
    assert.equal(placed.status, 201, 'Create one pickup through Tipami’s normal guest placement route')
    const { orderId, trackingToken } = placed.body.data
    assert(Number.isSafeInteger(orderId) && /^[a-f0-9]{24}$/.test(trackingToken))
    original = { orderId, trackingToken, visitor: initial.visitor }
  }

  let historyOffline = false
  let refusedHistory = false
  let retryStart = -1
  const guestOrders = (fromHome: boolean): SimulatorStep[] => [
    ...openIosDestination('Orders', fromHome),
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'scrollto', text: restaurant },
    { command: 'expectexact', text: restaurant, seconds: 35 },
  ]
  const steps: SimulatorStep[] = [
    { command: 'exec', name: 'buyer-create-receipt' },
    { command: 'back' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 40 },
    ...guestOrders(true),
    { command: 'exec', name: 'buyer-guest-receipt' },
    { command: 'shot', name: 'guest-receipt' },
    { command: 'scrollto', text: 'Track order' },
    { command: 'tapexact', text: 'Track order' },
    { command: 'expectid', text: 'native-track-scroll', seconds: 35 },
    { command: 'scrollto', text: 'native-track-change-items' },
    { command: 'tapid', text: 'native-track-change-items' },
    { command: 'scrollto', text: more },
    { command: 'tapid', text: more },
    { command: 'scrollto', text: extra },
    { command: 'labelid', id: extra, text: salmon.name + ' · +' + nativeMoney(salmon.priceDeltaCents, '€') },
    { command: 'tapid', text: extra },
    { command: 'expectexact', text: nativeMoney(unitCents, '€'), seconds: 15 },
    { command: 'labelid', id: 'native-dish-add-cta', text: 'Add to order' },
    { command: 'tapid', text: 'native-dish-add-cta' },
    { command: 'scrollto', text: 'native-track-change-confirm' },
    { command: 'exec', name: 'buyer-review-addition' },
    { command: 'expectexact', text: 'Food and drink · ' + nativeMoney(unitCents, '€'), seconds: 15 },
    { command: 'expectexact', text: 'Service fee · €1.23', seconds: 15 },
    { command: 'shot', name: 'guest-addition-quote' },
    { command: 'tapid', text: 'native-track-change-confirm' },
    { command: 'expectexact', text: 'Your order was updated.', seconds: 35 },
    { command: 'shot', name: 'guest-updated-pickup' },
    { command: 'terminate' },
    { command: 'exec', name: 'buyer-history-outage' },
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
    ...openIosDestination('Orders', true),
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'expectexact', text: 'Could not load your orders.', seconds: 35 },
    { command: 'labelid', id: 'native-orders-retry', text: 'Try again' },
    { command: 'exec', name: 'buyer-history-recovery' },
    { command: 'tapid', text: 'native-orders-retry' },
    { command: 'scrollto', text: restaurant },
    { command: 'expectexact', text: restaurant, seconds: 35 },
    { command: 'absentid', text: 'native-orders-retry' },
    { command: 'exec', name: 'buyer-guest-relaunched' },
    { command: 'shot', name: 'guest-relaunched' },
    { command: 'scrollto', text: 'native-referrals-toggle' },
    { command: 'tapexact', text: 'Referral rewards' },
    { command: 'scrollto', text: 'native-referrals-account' },
    { command: 'expectexact', text: 'Sign in with a verified email address to get a code.', seconds: 35 },
    { command: 'absentid', text: 'native-referrals-create' },
    { command: 'absentid', text: 'native-referrals-input' },
    { command: 'tab', text: 'Account' },
    { command: 'expectid', text: 'native-account-scroll', seconds: 45 },
    ...signInOnIos(email),
    ...guestOrders(false),
    { command: 'exec', name: 'buyer-account-linked-receipt' },
    { command: 'shot', name: 'account-linked-receipt' },
    { command: 'tab', text: 'Account' },
    { command: 'tab', text: 'Orders' },
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'exec', name: 'buyer-history-pending' },
    { command: 'shot', name: 'account-read-pending' },
    { command: 'tab', text: 'Account' },
    { command: 'tapexact', text: 'Sign out' },
    { command: 'expectexact', text: 'Sign in to Tipami', seconds: 45 },
    { command: 'tab', text: 'Orders' },
    { command: 'expectexact', text: empty, seconds: 45 },
    { command: 'exec', name: 'buyer-new-guest-history' },
    { command: 'shot', name: 'new-guest-receipt' },
    { command: 'wait', seconds: 1 },
    { command: 'expectexact', text: empty, seconds: 25 },
    { command: 'absent', text: restaurant },
  ]

  return {
    steps,
    historyRoute(path: string, headers: Headers) {
      if (path === historyPath)
        return headers.has('authorization') ? 'signed-in-history' : 'guest-history'
    },
    refuse(path: string) {
      if (!historyOffline || path !== historyPath)
        return false
      refusedHistory = true
      return true
    },
    async observe(path: string, headers: Headers, response: Response) {
      if (original && response.ok && path === `/api/orders/track/${original.trackingToken}/adjustments/quote`) {
        const quote = (await response.clone().json()).data
        assert(headers.get('x-visitor') === original.visitor, 'Quote the addition for the original guest')
        assert.equal(quote.kind, 'items')
        assert.deepEqual(quote.breakdown, [{ key: 'items', cents: unitCents }, { key: 'service', cents: 123 }])
        assert.equal(quote.amountCents, unitCents + 123)
        assert(Number.isSafeInteger(quote.pricing.totalCents))
        quotedTotal = quote.pricing.totalCents
      }
      if (original && response.status === 201 && path === `/api/orders/track/${original.trackingToken}/adjustments`)
        confirmed++
      if (path !== historyPath || !response.ok)
        return
      const read: History = {
        visitor: headers.get('x-visitor'),
        signedIn: headers.has('authorization'),
        orders: (await response.clone().json()).data,
      }
      history.push(read)
      if (holdNext && read.signedIn && containsFixture(read)) {
        holdNext = false
        heldHistory = read
        await new Promise<void>((resolve) => { releaseOld = resolve })
        oldResponseReleased = true
      }
    },
    async exec(name: string) {
      // The driver acknowledges exec failures. Screenshot uploads are separate evidence
      // and must never be responsible for creating or identifying the buyer's order.
      if (name === 'buyer-create-receipt') {
        await createReceipt()
        return true
      }
      if (name === 'buyer-guest-receipt') {
        guestBeforeRelaunch = history.at(-1)
        assert(containsFixture(guestBeforeRelaunch), 'The first guest history includes the scheduled pickup')
        return true
      }
      if (name === 'buyer-guest-relaunched') {
        guestAfterRelaunch = history.slice(retryStart).at(-1)
        assert(containsFixture(guestAfterRelaunch), 'The retry returned the scheduled pickup')
        return true
      }
      if (name === 'buyer-account-linked-receipt') {
        accountHistory = history.at(-1)
        assert(accountHistory?.signedIn && containsFixture(accountHistory), 'Sign-in returned the linked pickup')
        holdNext = true
        return true
      }
      if (name === 'buyer-review-addition') {
        assert(original)
        await waitFor(() => quotedTotal, 15_000, { label: 'The guest received the price of the selected addition' })
        const counts = database.query<{ lines: number }, [number]>('SELECT COUNT(*) AS lines FROM order_items WHERE order_id = ?').get(original.orderId)
        assert.equal(counts?.lines, 1, 'A quote leaves the original kitchen ticket alone')
        return true
      }
      if (name === 'buyer-history-pending') {
        // Prove the response is held before recording the screen and signing out.
        await waitFor(() => heldHistory, 8_000, { label: 'The installed app started a second signed-in history request' })
        return true
      }
      if (name === 'buyer-history-outage') {
        historyOffline = true
        return true
      }
      if (name === 'buyer-history-recovery') {
        assert(refusedHistory, 'The simulator saw an intentional history outage')
        historyOffline = false
        retryStart = history.length
        return true
      }
      if (name !== 'buyer-new-guest-history')
        return false

      assert(original && heldHistory && releaseOld, 'The signed-in response must stay pending across sign-out')
      const oldVisitor = original.visitor
      const since = history.indexOf(heldHistory) + 1
      newGuest = await waitFor(
        () => history.slice(since).find(read => !read.signedIn && Boolean(read.visitor) && read.visitor !== oldVisitor),
        12_000,
        { label: 'The installed buyer requested history with a fresh guest identity after signing out' },
      )
      assert.equal(newGuest.orders.length, 0, 'The fresh guest history must be empty')
      releaseOld()
      await waitFor(() => oldResponseReleased, 5_000, { label: 'The delayed signed-in response was released to the app' })
      return true
    },
    close() {
      releaseOld?.()
    },
    verify() {
      for (const read of [guestBeforeRelaunch, guestAfterRelaunch])
        assert(read && !read.signedIn && read.visitor === original?.visitor && containsFixture(read), 'Both guest visits must show the same receipt')
      assert(accountHistory?.signedIn && containsFixture(accountHistory), 'Sign-in must link the exact guest receipt')
      assert(original)
      assert.equal(confirmed, 1, 'Only one order change was created')
      assert(quotedTotal)
      for (const read of [guestAfterRelaunch, accountHistory])
        assert.equal(read?.orders.find(row => row.id === original?.orderId)?.totalCents, quotedTotal, 'History keeps the confirmed total')
      const ticket = database.query<{ price: number, quantity: number, modifier: number, portions: number }, [number, number]>(`
        SELECT i.price, i.quantity, m.modifier_id AS modifier, m.quantity AS portions
        FROM order_items i LEFT JOIN order_item_modifiers m ON m.order_item_id = i.id
        WHERE i.order_id = ? AND i.product_id = ?
      `).all(original.orderId, pancakes.id)
      assert.deepEqual(ticket, [{ price: unitCents, quantity: 1, modifier: salmon.id, portions: 1 }])
      const buyer = database.query<{ email: string }, [number]>(`
        SELECT users.email FROM orders
        JOIN customers ON customers.id = orders.customer_id
        JOIN users ON users.id = customers.user_id
        WHERE orders.id = ?
      `).get(original.orderId)
      assert.equal(buyer?.email, email)
      assert(heldHistory && oldResponseReleased, 'Release the old authenticated history response after sign-out')
      assert(newGuest, 'Observe the fresh guest’s empty history before verifying the sign-out journey')
      return { configuredAddition: true, sameGuestAfterRelaunch: true, receiptLinked: true, previousResponseReleased: true, newGuestHistoryCount: newGuest.orders.length }
    },
  }
}
