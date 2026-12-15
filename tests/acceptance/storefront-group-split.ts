import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { findCancellation } from '../../app/Actions/Order/cancel'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { sandboxKeys } from '../../app/Actions/Payment/sandbox'
import { createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import { nativePaymentReturnPath, restoreNativeBrowserCheckout } from '../../resources/lib/native-payment-return'
import { Cdp, click, launch, waitFor, type LaunchedChrome } from '@stacksjs/testing/browser'

assert.equal(process.env.TIPAMI_GROUP_SANDBOX, '1')
assert.equal(process.env.APP_ENV, 'development')
assert(process.env.RUNNER_TEMP && process.env.DB_DATABASE_PATH?.startsWith(process.env.RUNNER_TEMP + '/'))
assert(!('reason' in sandboxKeys()))
using database = new Database(process.env.DB_DATABASE_PATH, { readonly: true })
const site = new URL(Bun.argv[2]!)
assert.equal(site.origin, process.env.APP_URL)
assert.equal(site.hostname, '127.0.0.1')

// Stripe owns the cross-origin frame. Use the accessible labels Chrome exposes
// and keyboard input so Stripe validates, tokenizes and confirms both cards.
async function fillCard(browser: LaunchedChrome, receipt = '[data-share-receipt]') {
  const page = browser.cdp
  await waitFor(() => page.evaluate("!!document.querySelector('[data-payment-order] button.storefront-cta:enabled')"), 30_000)
  const { root } = await page.send('DOM.getDocument')
  const { nodeId } = await page.send('DOM.querySelector', {
    nodeId: root.nodeId, selector: '[data-card-element] iframe[title="Secure payment input frame"]',
  })
  const { node } = await page.send('DOM.describeNode', { nodeId })
  const targets = await (await fetch('http://127.0.0.1:' + browser.port + '/json/list')).json() as Array<{ id: string, url: string, webSocketDebuggerUrl: string }>
  const target = targets.find(t => t.id === node.frameId)
  assert(target && new URL(target.url).origin === 'https://js.stripe.com')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = reject
  })
  const frame = new Cdp(socket)
  try {
    for (const [label, text] of [['Card number', '4242424242424242'], ['Expiration date', '1234'], ['Security code', '123'], ['ZIP code', '90401']] as const) {
      // Stripe can replace the remaining fields after identifying the card.
      const { nodes } = await frame.send('Accessibility.getFullAXTree')
      const field = nodes.find((n: any) => n.role.value === 'textbox' && (n.name.value === label
        || (label === 'Expiration date' && n.name.value === 'Expiration (MM/YY)')))
      if (!field && label === 'ZIP code')
        continue
      assert(field, label)
      await frame.send('DOM.focus', { backendNodeId: field.backendDOMNodeId })
      await page.send('Input.insertText', { text })
      await waitFor(async () => {
        const tree = await frame.send('Accessibility.getFullAXTree')
        const input = tree.nodes.find((n: any) => n.backendDOMNodeId === field.backendDOMNodeId)
        return input?.value?.value?.replace(/\D/g, '') === text
      }, 3000, { label })
    }
  }
  finally {
    frame.disconnect()
  }
  console.log('Card fields validated')
  await click(page, '[data-payment-order] button.storefront-cta')
  await waitFor(() => page.evaluate(`!!document.querySelector('${receipt}')`), 30_000)
}

async function cancelAndVerify(database: Database, groupId: number) {
  const orders = database.query<{ id: number }, [number]>('SELECT id FROM orders WHERE group_order_id = ?').all(groupId)
  assert.equal(orders.length, 1)
  const orderId = orders[0]!.id
  assert((await advanceOrder(orderId, 'CANCELLED')).ok)
  const cancellation = await findCancellation('order_id', orderId)
  assert(cancellation)
  for (let attempt = 0; attempt < 6; attempt++) {
    await reconcileOrderCancellation(cancellation.id, attempt)
    if ((await findCancellation('order_id', orderId))?.payment_state !== 'pending')
      break
    await Bun.sleep(2000)
  }
  const shares = database.query<{ stripe_payment_intent_id: string, amount_cents: number }, [number]>('SELECT stripe_payment_intent_id, amount_cents FROM group_order_shares WHERE group_order_id = ?').all(groupId)
  assert.equal(shares.length, 2)
  const { stripe } = await import('@stacksjs/payments')
  for (const share of shares) {
    const refunds = await stripe.refunds.list({ payment_intent: share.stripe_payment_intent_id })
    assert.equal(refunds.data.length, 1)
    assert.equal(refunds.data[0]!.amount, share.amount_cents)
    assert.equal(refunds.data[0]!.status, 'succeeded')
  }
  console.log('Verified one ticket and two full sandbox refunds.')
}

async function verifySplit(origin: string, native = false) {
  const storage = new Map<string, string>()
  const device = {
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage: {
      get: (key: string) => storage.get(key),
      set: (key: string, value: string) => storage.set(key, value),
      setIfAbsent(key: string, value: string) {
        if (storage.has(key))
          return false
        storage.set(key, value)
        return true
      },
    },
  }
  const restart = () => createNativeApi(device, origin)
  const app = nativeCheckout(restart(), device, 'nonna-pia')
  let groupId = 0

  const options = { shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } }
  const browser = await launch(options)
  let guest: typeof browser | undefined
  const { cdp } = browser

  try {
    await cdp.send('Page.navigate', { url: origin + '/places/nonna-pia' })
    await click(cdp, 'button[aria-label="Add Bread and Oil"]', { timeoutMs: 25_000 })
    await click(cdp, '.group-order-callout button')
    await click(cdp, '#group-host-name')
    await cdp.send('Input.insertText', { text: 'Alex' })
    await click(cdp, '[data-group-sheet] form button[type=submit]')
    await waitFor(() => cdp.evaluate("Boolean(document.querySelector('#group-link')?.value)"), 10_000)
    const invitation = await cdp.evaluate<string>("document.querySelector('#group-link').value")
    assert.equal(new URL(invitation).origin, origin)
    await click(cdp, { selector: '[data-group-sheet] button', text: 'Done' })
    await click(cdp, '[data-testid="place-floating-view-cart"]')
    const checkout = '[data-checkout-step=cart] .checkout-foot button.storefront-cta'
    await waitFor(() => cdp.evaluate(`document.querySelector('${checkout}')?.disabled === false`), 10_000)
    guest = await launch(options)
    const visitor = guest.cdp
    const groupCode = new URL(invitation).searchParams.get('group')
    assert(groupCode)
    const api = '/api/groups/' + groupCode
    const mine = async () => (await restart().send(api + '/split/mine')).body.data
    if (native) {
      const group = await app.send(api + '?business=nonna-pia')
      const productId = group.body.data.members[0].lines[0].productId
      const joined = await app.send(api + '/lines', 'POST', { name: 'Sam', lines: [{ productId, quantity: 1 }] })
      assert.equal(joined.status, 200)
      await app.saveGroup({ code: groupCode, name: 'Sam' })
    }
    else {
      await visitor.send('Page.navigate', { url: invitation })
      await click(visitor, '#group-member-name')
      await visitor.send('Input.insertText', { text: 'Sam' })
      await click(visitor, '[data-group-sheet] form button[type=submit]')
      await click(visitor, 'button[aria-label="Add Bread and Oil"]')
    }
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-group-lines]')?.innerText.includes('Sam')`),
      15_000, { label: 'The host receives the guest’s dish' })
    await click(cdp, checkout)
    await click(cdp, { selector: '[data-checkout-step=addons] .checkout-foot button', text: 'No thanks' })
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-checkout-step=checkout]')?.offsetWidth)`), 10_000)
    await click(cdp, { selector: '[data-checkout-step=checkout] .segmented button > span', text: 'Pickup' })
    await click(cdp, { selector: '.time-card-title', text: 'Schedule' })
    // Both diners need time to enter a card before the kitchen starts preparation.
    await click(cdp, '.day-chips .day-chip:nth-of-type(2)')
    await waitFor(() => cdp.evaluate(`document.querySelector('.day-chip:nth-of-type(2)')?.getAttribute('aria-pressed') === 'true'`), 10_000)
    await click(cdp, '.schedule-window:first-of-type')
    await click(cdp, '.schedule-windows ~ button.storefront-cta')
    await click(cdp, '[data-group-split]:enabled')
    if (!native) {
      await waitFor(() => visitor.evaluate("!!document.querySelector('[data-group-banner] a[href*=payment]')"), 15_000)
      await click(visitor, '[data-group-banner] a[href*=payment]')
    }
    const group = database.query<{ id: number }, [string]>('SELECT id FROM group_orders WHERE code = ?').get(groupCode)
    assert(group)
    groupId = group.id
    const web = native ? [cdp] : [cdp, visitor]
    for (const page of web) {
      await waitFor(() => page.evaluate("!!document.querySelector('[data-group-deadline]')?.innerText.includes('place the order by')"), 10_000)
      await click(page, '[data-share-pay]')
      await waitFor(() => page.evaluate("!!document.querySelector('[data-card-element] iframe')"), 30_000)
      assert.equal(await page.evaluate('document.documentElement.scrollWidth'), 320)
    }
    async function openShare() {
      const bill = await mine()
      assert(!bill.isHost && !bill.checkout && !bill.trackingToken)
      const path = api + '/split/' + bill.share.uuid
      const link = await app.send(path + '/native', 'POST')
      assert.equal(link.status, 200)
      const target = await app.groupPaymentBrowserPath(link.body.data.path, groupCode!, bill.share.uuid)
      await visitor.send('Page.navigate', { url: origin + target })
      await waitFor(() => visitor.evaluate("!!document.querySelector('[data-card-element] iframe')"), 30_000)
      assert.equal(await visitor.evaluate('location.hash'), '')
      return path
    }
    if (native) {
      const first = await openShare()
      await visitor.send('Page.navigate', { url: 'about:blank' })
      const stopped = await app.send(first + '/card', 'POST', { cancel: true })
      assert.equal(stopped.body.data.canceled, true)
      assert.notEqual(await openShare(), first)
    }
    await fillCard(browser)
    assert.equal(await cdp.evaluate("!!document.querySelector('[data-place-group]')"), false)
    // The guest must recover the bound card after losing the page.
    const intents = () => database.query<{ stripe_payment_intent_id: string }, [number]>('SELECT stripe_payment_intent_id FROM group_order_shares WHERE group_order_id = ? ORDER BY id').all(groupId).map(row => row.stripe_payment_intent_id)
    const initial = intents()
    assert(initial.length === 2 && initial.every(Boolean) && new Set(initial).size === 2)
    if (native) {
      await visitor.send('Page.navigate', { url: 'about:blank' })
      await openShare()
      await fillCard(guest, 'a.storefront-cta[href^="tipami://payment-return"]')
      const callback = await visitor.evaluate<string>('document.querySelector("a.storefront-cta").href')
      const ref = new URL(callback).searchParams.get('ref')!
      assert.equal(await nativePaymentReturnPath(restart(), device, ref), '/places/nonna-pia?group=' + groupCode)
      // A killed Android task can restart without receiving Safari or Chrome's callback.
      // The fresh client must recover solely from secure storage and the server receipt.
      const restored: string[] = []
      const stop = restoreNativeBrowserCheckout({
        ...device, platform: 'android', navigation: { open: path => restored.push(path) },
      }, restart())
      try {
        await waitFor(() => restored.length > 0, 10_000, { label: 'The paid group reopens without a callback' })
        assert.deepEqual(restored, ['/places/nonna-pia?group=' + groupCode])
      }
      finally {
        stop()
      }
      assert.equal((await mine()).share.status, 'paid')
      assert.equal((await app.send(api + '/split/place', 'POST')).ok, false)
    }
    else {
      const previous = (await visitor.send('Page.getFrameTree')).frameTree.frame.loaderId
      await visitor.send('Page.reload', { loaderId: previous })
      await waitFor(async () => {
        const current = (await visitor.send('Page.getFrameTree')).frameTree.frame.loaderId
        return Boolean(current && current !== previous)
      }, 30_000, { label: 'Guest committed the new document' })
      await waitFor(() => visitor.evaluate("document.readyState === 'complete' && !!document.querySelector('[data-card-element] iframe')"), 30_000)
      await fillCard(guest)
    }
    assert(initial.every((id, i) => id === intents()[i]))
    assert.equal(await visitor.evaluate("!!document.querySelector('[data-place-group]')"), false)
    await click(cdp, '[data-place-group]', { timeoutMs: 20_000 })
    for (const page of web) {
      await waitFor(() => page.evaluate("!!document.querySelector('[data-group-ordered]')"), 20_000)
      assert.equal(await page.evaluate("!!document.querySelector('a[href^=\"/track?\"]')"), page === cdp)
    }
    await cancelAndVerify(database, groupId)
    for (const page of web) {
      await waitFor(() => page.evaluate(`document.querySelector('[data-share-receipt]')?.innerText.includes('Refunded')
        && document.querySelectorAll('[data-group-bill] section:last-of-type li').length === 2
        && [...document.querySelectorAll('[data-group-bill] section:last-of-type li')].every(row => row.innerText.includes('Refunded'))`), 20_000)
    }
    if (native) {
      const bill = await mine()
      assert.equal(bill.receipt.refundedCents, bill.share.amountCents)
      assert.equal(bill.trackingToken, null)
      console.log('Native guest canceled, resumed, paid and recovered the refunded receipt.')
    }
    console.log('Both diners recovered receipts at 320px. Only the host placed and tracked the order.')
  }
  finally {
    await guest?.close()
    await browser.close()
    if (groupId)
      await cleanUpCards(groupId)
  }
}

// Clean up even if a browser assertion fails midway through payment.
async function cleanUpCards(groupId: number) {
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  const shares = database.query<{ stripe_payment_intent_id: string, uuid: string }, [number]>('SELECT stripe_payment_intent_id, uuid FROM group_order_shares WHERE group_order_id = ?').all(groupId)
  for (const share of shares) {
    const id = share.stripe_payment_intent_id
    if (!id)
      continue
    const intent = await stripe.paymentIntents.retrieve(id)
    assert(intent.livemode === false && intent.metadata?.groupShareUuid === share.uuid)
    if (intent.status === 'succeeded') {
      if (!(await stripe.refunds.list({ payment_intent: id })).data.length)
        await stripe.refunds.create({ payment_intent: id }, { idempotencyKey: stacksIdempotencyKey('tipami.test.group.refund', id) })
    }
    else if (intent.status !== 'canceled') {
      await stripe.paymentIntents.cancel(id)
    }
  }
}

await verifySplit(site.origin)
await verifySplit(site.origin, true)
