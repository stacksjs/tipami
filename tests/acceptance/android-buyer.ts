import type { MenuItem } from '../../app/Actions/Order/menu'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
import { nativeMoney } from '../../resources/functions/native-api'
import { buyerSchedule, city, confirmation, dish, recoveredBuyerOrder, restaurant, slug, street } from './support/demo-kitchen'
import { reviewBuyerCheckout } from './support/android-checkout'
import { packageName, startAndroidDevice } from './android-device'
import { androidExitReasons } from './android-exit-reasons'
import { forwardTrackingStream } from './android-tracking-stream'
import { prepareTrackingJourney } from './native-tracking'
import { holdsFor } from './support/wait'
import { signInOnAndroid } from './support/sign-in'

const [apk, databasePath, artifactsDirectory] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && databasePath && artifactsDirectory && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')

const origin = 'http://localhost:17227'
const environment = await fetch(`${origin}/api/payment/notice`, { signal: AbortSignal.timeout(20_000) })
assert.equal(environment.status, 200)
assert.equal((await environment.json()).data?.sandbox, false, 'Use the isolated demo storefront for this acceptance run')

using database = new Database(databasePath, { readonly: true })
const liveTracking = process.env.TIPAMI_ANDROID_TEST_JOURNEY === 'tracking'
  ? await prepareTrackingJourney(database, origin)
  : null
const business = database.query<{ id: number }, [string]>('SELECT id FROM businesses WHERE slug = ? AND is_partner = 1').get(slug)
assert(business, 'The demo restaurant must exist before checkout')
const demoBuyerEmail = 'customer@tipami.test'
const firstOrderId = database.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM orders').get()!.id
interface Order {
  id: number
  customer_id: number
  order_type: 'PICKUP' | 'DELIVERY'
  total_amount: number
  delivery_fee: number
  delivery_address: string
  scheduled_for: string
  tracking_token: string
  requires_checkout_payment: number
}
const buyerOrders = database.query<Order, [number, number]>(`
  SELECT id, customer_id, order_type, total_amount, delivery_fee, delivery_address, scheduled_for,
    tracking_token, requires_checkout_payment
  FROM orders WHERE business_id = ? AND id > ? ORDER BY id
`)
const attempts = database.query<{ count: number }, [number]>(
  'SELECT COUNT(*) AS count FROM order_idempotency WHERE order_id = ?',
)
const ownOrders = () => buyerOrders.all(business.id, firstOrderId)
const amount = (cents: number) => nativeMoney(cents, '€', 'en')

type Fulfilment = 'pickup' | 'delivery'
type Placement = { fulfilment: Fulfilment, key: string, visitor: string | null, orderId?: number }
type Quote = { productIds: number[], fulfilment: Fulfilment, deliveryFeeCents: number, totalCents: number }
type HistoryRead = { visitor: string | null, signedIn: boolean, orders: Array<{ id: number, trackingToken: string }> }
type DiscoverPhase = 'first' | 'reset' | 'retained'
type DiscoverRead = { phase: DiscoverPhase, partnersOnly: boolean, status: number | null, total?: number, allPartners?: boolean }
const submissions: Placement[] = []
const quotes: Quote[] = []
const recoveries: Array<{ key: string, orderId: number, trackingToken: string }> = []
const historyReads: HistoryRead[] = []
const trackingReads: string[] = []
const itemChanges: Array<{ path: string, lines: unknown[], amountCents: number }> = []
const traffic: Array<{ action: string, status: number }> = []
const browseReads: DiscoverRead[] = []
let dropDeliveryReply = false
let blockedAutomaticRecovery = false
let interrupted: Placement | undefined
let proxyError: string | undefined
let confirmedDeliveryAddress = false
let discoverPhase: DiscoverPhase | null = null

// Route calls go to the real isolated storefront. Interrupt the armed delivery
// after the server commits and headers reach the device, leaving the body incomplete.
async function forward(request: IncomingMessage, reply: ServerResponse) {
  const incoming = new URL(request.url ?? '/', origin)
  const target = new URL(origin)
  target.pathname = incoming.pathname
  target.search = incoming.search
  const method = request.method ?? 'GET'
  const browse: DiscoverRead | null = discoverPhase && method === 'GET' && incoming.pathname === '/api/businesses'
    ? { phase: discoverPhase, partnersOnly: incoming.searchParams.get('partners_only') === '1', status: null as number | null }
    : null
  if (browse)
    browseReads.push(browse)
  const headers = new Headers()
  for (const [index, name] of request.rawHeaders.entries()) {
    if (index % 2 === 0)
      headers.append(name, request.rawHeaders[index + 1]!)
  }
  headers.set('accept-encoding', 'identity')
  for (const name of ['connection', 'content-length', 'transfer-encoding'])
    headers.delete(name)

  const startedAt = performance.now()
  if (method === 'GET' && incoming.pathname === '/api/orders/tracking/events') {
    await forwardTrackingStream(target, headers, reply, liveTracking
      ? response => liveTracking.observe(incoming.pathname, headers, startedAt, response)
      : undefined)
    return
  }

  const chunks: Buffer[] = []
  for await (const chunk of request)
    chunks.push(Buffer.from(chunk))
  const body = chunks.length ? Buffer.concat(chunks) : undefined
  const placing = method === 'POST' && incoming.pathname === '/api/orders'
  const quoting = method === 'POST' && incoming.pathname === '/api/orders/quote'
  const recovering = method === 'GET' && incoming.pathname.startsWith('/api/checkout/attempts/')
  const tracking = method === 'GET' && incoming.pathname.startsWith('/api/orders/track/')
  const readingHistory = method === 'GET' && incoming.pathname === '/api/orders/mine'
  const verifyingAddress = method === 'POST' && incoming.pathname === '/api/addresses/confirm'
  const readingRestaurant = method === 'GET' && incoming.pathname === `/api/businesses/${slug}`
  const draft = placing || quoting ? JSON.parse(body?.toString('utf8') ?? '{}') : undefined
  const visitor = headers.get('x-visitor')
  const placement: Placement | undefined = placing ? { fulfilment: draft.fulfilment, key: draft.placementKey, visitor } : undefined
  if (placement)
    submissions.push(placement)

  if (recovering && incoming.pathname === `/api/checkout/attempts/${interrupted?.key}` && !blockedAutomaticRecovery) {
    blockedAutomaticRecovery = true
    traffic.push({ action: 'recover', status: 503 })
    reply.writeHead(503).end()
    return
  }

  const response = await fetch(target, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(25_000) })
  await liveTracking?.observe(incoming.pathname, headers, startedAt, response)
  const result = Buffer.from(await response.arrayBuffer())
  if (browse) {
    browse.status = response.status
    if (response.ok) {
      const page = JSON.parse(result.toString('utf8')) as { data: { isPartner: boolean }[], total: number }
      browse.total = page.total
      browse.allPartners = page.data.length > 0 && page.data.every(place => place.isPartner)
    }
  }
  const action = placing ? 'place' : quoting ? 'quote' : recovering ? 'recover' : tracking ? 'track' : readingHistory ? 'history' : verifyingAddress ? 'confirm address' : readingRestaurant ? 'restaurant' : ''
  if (action)
    traffic.push({ action, status: response.status })

  response.headers.forEach((value, name) => {
    if (!['connection', 'content-encoding', 'content-length', 'set-cookie', 'transfer-encoding'].includes(name))
      reply.setHeader(name, value)
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length)
    reply.setHeader('set-cookie', cookies)

  if (response.ok && method === 'POST' && incoming.pathname.endsWith('/adjustments/quote')) {
    const change = JSON.parse(body?.toString('utf8') ?? '{}')
    if (change.kind === 'items')
      itemChanges.push({ path: incoming.pathname, lines: change.lines, amountCents: JSON.parse(result.toString('utf8')).data.amountCents })
  }

  if (response.ok && (placing || quoting || recovering || verifyingAddress)) {
    const data = JSON.parse(result.toString('utf8')).data
    if (verifyingAddress)
      confirmedDeliveryAddress = data.line === street && data.city === city && typeof data.confirmationToken === 'string'
    if (draft && quoting)
      quotes.push({
        productIds: draft.lines.map((line: { productId: number }) => line.productId),
        fulfilment: draft.fulfilment,
        deliveryFeeCents: data.deliveryFeeCents,
        totalCents: data.totalCents,
      })
    if (recovering) {
      const receipt = recoveredBuyerOrder(data)
      if (receipt)
        recoveries.push({ key: incoming.pathname.split('/').at(-1)!, orderId: receipt.orderId, trackingToken: receipt.trackingToken })
    }
    if (placement) {
      placement.orderId = data.orderId
      if (dropDeliveryReply && placement.fulfilment === 'delivery') {
        dropDeliveryReply = false
        interrupted = placement
        reply.setHeader('content-length', result.length)
        reply.writeHead(response.status)
        // Receiving headers prevents the Android HTTP client from treating this
        // as a connection failure it can transparently retry before any response.
        reply.write(result.subarray(0, Math.floor(result.length / 2)), () => reply.socket?.end())
        return
      }
    }
  }
  if (tracking && response.ok)
    trackingReads.push(incoming.pathname.split('/').at(-1)!)
  if (readingHistory && response.ok)
    historyReads.push({ visitor, signedIn: headers.has('authorization'), orders: JSON.parse(result.toString('utf8')).data })
  reply.writeHead(response.status)
  reply.end(result)
}

const device = await startAndroidDevice(sdk, artifactsDirectory)
const transport = createServer((request, reply) => {
  void forward(request, reply).catch((error) => {
    const path = new URL(request.url ?? '/', origin).pathname
    const operation = path === '/api/businesses' ? 'Discover catalog' : path === '/api/orders/tracking/events' ? 'tracking stream' : 'another API request'
    const failure = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'could not be forwarded'
    proxyError ??= `${operation} ${failure}`
    reply.destroy()
  })
})

async function review(fulfilment: Fulfilment, schedule: Awaited<ReturnType<typeof buyerSchedule>>) {
  const pressReview = await reviewBuyerCheckout(device, fulfilment, schedule, { includeAddons: fulfilment === 'pickup' })
  if (fulfilment === 'delivery')
    assert.equal(confirmedDeliveryAddress, true, 'The registry confirmed the address on the device')
  const quote = quotes.at(-1)
  assert(quote && quote.fulfilment === fulfilment && quote.totalCents > 0)
  await device.visible(`Total · ${amount(quote.totalCents)}`, 'down')
  return { ...quote, pressReview }
}

async function track(order: Order) {
  await device.visible('Order received')
  await device.visible(amount(order.total_amount))
  await device.press('Track order', 'down')
  await device.visible('native-track-scroll')
  await device.visible('Order received')
  await device.visible(restaurant)
  await device.visible(order.order_type === 'DELIVERY' ? confirmation : 'Pickup address', 'down')
  await device.visible(`1 × ${dish}`, 'down')
  await device.visible(amount(order.total_amount), 'down')
  assert(trackingReads.includes(order.tracking_token), 'Tracking opened the same order that checkout placed')
}

async function openOrderableDiscover(phase: 'first' | 'retained') {
  discoverPhase = phase
  await device.press('Find somewhere to order from')
  await device.visible('native-discover-scroll')
  const filtered = await waitFor(() => browseReads.find(read => read.phase === phase && read.partnersOnly && read.status === 200), 15_000, {
    label: `The empty Orders action opened the ${phase} Discover tab filtered to orderable places`,
  })
  assert(filtered.total && filtered.allPartners, 'The filtered catalog contains only partner places')
  await device.visible(`${filtered.total} ${filtered.total === 1 ? 'place' : 'places'}`, 'down')
  await device.visible('native-discover-card', 'down')
  return filtered.total
}

async function relaunchHome() {
  await device.adb('shell', 'am', 'force-stop', packageName)
  const launcherIntent = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']
  const launcher = (await device.adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', ...launcherIntent, '-p', packageName)).split('\n').at(-1)
  assert(launcher?.startsWith(`${packageName}/`), 'Android resolved the installed app’s launcher activity')
  await device.adb('shell', 'am', 'start', '-W', ...launcherIntent, '-n', launcher)
  await device.visible('native-home-scroll')
}

function assertRecovered(order: Order, key: string, from: number) {
  assert(recoveries.slice(from).some(receipt => receipt.key === key && receipt.orderId === order.id && receipt.trackingToken === order.tracking_token),
    'Checkout reopened the original receipt and tracking reference after relaunch')
}

async function verifyBuyerJourney() {
  for (const launch of ['cold', 'warm']) {
    await device.open(`places/${slug}`)
    await device.visible('native-place-scroll')
    await device.visible(restaurant)
    await device.press('Back')
    await device.visible('native-home-scroll')
    console.log(`One Back returned to Home after a ${launch} restaurant link.`)
  }

  await device.open('t/00000000000000000000000000000000')
  await device.visible('Your table')
  await device.visible('Could not open this table.')
  await device.press('Back')
  await device.visible('native-home-scroll')

  const schedule = await buyerSchedule(origin)
  const { slot } = schedule
  const pickupQuote = await review('pickup', schedule)
  assert.equal(new Set(pickupQuote.productIds).size, 6, 'The pickup quote includes the original dish and five distinct add-ons')
  await pickupQuote.pressReview('order')
  await pickupQuote.pressReview('back')
  assert.equal(submissions.length, 0, 'Going back from the long review sends no order')
  await pickupQuote.pressReview('order')
  await device.adb('shell', 'input', 'keyevent', 'KEYCODE_HOME')
  await holdsFor(() => submissions.length === 0, 5_500, 'The inactive checkout never sends a placement request')
  assert.deepEqual(ownOrders(), [], 'Leaving the app on the last look places no pickup')
  await device.adb('shell', 'am', 'start', '-W', '-n', `${packageName}/.MainActivity`)
  await device.visible('native-checkout-scroll')
  await device.visible('native-place-order', 'down')
  console.log('Android closed the last look in the background and restored the reviewed total.')
  await pickupQuote.pressReview('order')
  await pickupQuote.pressReview('confirm')
  await device.visible('Track order')
  const [pickup] = ownOrders()
  assert(pickup && pickup.order_type === 'PICKUP')
  const items = database.query<{ product_id: number, quantity: number }, [number]>(
    'SELECT product_id, quantity FROM order_items WHERE order_id = ? ORDER BY product_id',
  ).all(pickup.id)
  assert.deepEqual(items.map(item => item.product_id), pickupQuote.productIds.toSorted((a, b) => a - b))
  assert(items.every(item => item.quantity === 1), 'Every selected dish was submitted once')
  assert.equal(pickup.total_amount, pickupQuote.totalCents)
  assert.equal(new Date(pickup.scheduled_for).toISOString(), new Date(slot).toISOString())
  assert.equal(pickup.requires_checkout_payment, 0)
  const pickupSubmission = submissions[0]
  assert(pickupSubmission && pickupSubmission.orderId === pickup.id)
  await relaunchHome()
  await device.press('Carts')
  await device.visible('native-carts-scroll')
  await device.visible('Order placed')
  await device.visible('Receipt')
  const beforeReceipt = recoveries.length
  await device.press('native-cart-view-' + slug)
  await track(pickup)
  assertRecovered(pickup, pickupSubmission.key, beforeReceipt)
  assert.equal(attempts.get(pickup.id)?.count, 1)
  assert.deepEqual(submissions.map(attempt => attempt.orderId), [pickup.id])
  console.log('Android confirmed the same six dishes after Back and backgrounding, then reopened the pickup receipt after relaunch.')

  const deliveryQuote = await review('delivery', schedule)
  assert(deliveryQuote.deliveryFeeCents > 0, 'The delivery quote includes delivery')
  dropDeliveryReply = true
  await deliveryQuote.pressReview('order')
  await deliveryQuote.pressReview('confirm')
  await device.visible('native-check-submitted-order')
  await device.visible('We haven’t confirmed your order yet. Check its status before placing another.')
  assert(blockedAutomaticRecovery, 'An unavailable automatic lookup leaves the submitted order recoverable after relaunch')
  const [, delivery] = ownOrders()
  assert(interrupted && delivery && delivery.order_type === 'DELIVERY')
  assert.equal(interrupted.orderId, delivery.id)
  assert.equal(delivery.customer_id, pickup.customer_id)
  assert.equal(delivery.total_amount, deliveryQuote.totalCents)
  assert.equal(delivery.delivery_fee, deliveryQuote.deliveryFeeCents)
  assert.equal(delivery.delivery_address, confirmation)
  assert.equal(new Date(delivery.scheduled_for).toISOString(), new Date(slot).toISOString())

  await device.adb('shell', 'am', 'force-stop', packageName)
  await device.open(`places/${slug}`)
  await device.visible('Continue order')
  await device.press('native-review-checkout')
  const beforeRecovery = recoveries.length
  await device.press('native-check-submitted-order')
  await track(delivery)
  assert.deepEqual(ownOrders().map(order => order.id), [pickup.id, delivery.id])
  assert.equal(attempts.get(delivery.id)?.count, 1)
  assert.deepEqual(submissions.map(attempt => attempt.orderId), [pickup.id, delivery.id])
  assertRecovered(delivery, interrupted.key, beforeRecovery)
  console.log('Android recovered and tracked the same scheduled delivery after the response was lost and the app relaunched.')

  const originalVisitor = submissions[0]?.visitor
  assert(originalVisitor && submissions.every(attempt => attempt.visitor === originalVisitor), 'Both checkouts sent the same secure visitor')
  await device.open('orders')
  await device.visible('native-orders-scroll')
  await device.visible(restaurant)
  await device.visible(amount(delivery.total_amount))
  const history = historyReads.at(-1)
  assert(history && !history.signedIn && history.visitor === originalVisitor, 'Orders reopened the same guest after relaunch')
  for (const order of [pickup, delivery])
    assert(history.orders.some(item => item.id === order.id && item.trackingToken === order.tracking_token), 'Guest history contains both checkout receipts')

  await relaunchHome()
  await device.press('native-home-active-add-items', 'up')
  await device.visible('native-track-scroll')
  await device.visible('Added to this order, as long as the kitchen has not started on it.', 'down')
  assert.equal(trackingReads.at(-1), delivery.tracking_token, 'Add items opens the same scheduled delivery')
  const menu = await fetch(`${origin}/api/businesses/${slug}/menu`).then(response => response.json())
  const dishes = menu.data.sections.flatMap((section: { items: MenuItem[] }) => section.items) as MenuItem[]
  const pancakes = dishes.find(item => item.name === 'Reibekuchen')
  const salmon = pancakes?.groups.flatMap(group => group.options).find(option => option.name === 'Lachs')
  assert(pancakes && salmon)
  await device.press('native-track-change-more-' + pancakes.id, 'down')
  await device.visible('native-dish-add-cta')
  await device.tapNode(await device.visible(/^Lachs(?: ·|$)/, 'down'))
  await device.visible(amount(pancakes.priceCents + salmon.priceDeltaCents))
  await device.press('native-dish-add-cta')
  const change = await waitFor(() => itemChanges.at(-1), 15_000, { label: 'The server priced the new portion' })
  assert(change.path === `/api/orders/track/${delivery.tracking_token}/adjustments/quote`, 'The extra belongs to the scheduled delivery')
  assert.deepEqual(change.lines, [{ productId: pancakes.id, quantity: 1, modifierIds: [salmon.id], notes: '' }])
  assert(change.amountCents > 0)
  await device.visible('Add to order for ' + amount(change.amountCents), 'down')
  assert.equal(ownOrders().find(order => order.id === delivery.id)?.total_amount, delivery.total_amount)
  console.log('Android priced the selected extra on the scheduled order without changing the ticket before confirmation.')
  await device.press('Back', 'up')
  await device.visible('native-home-scroll')
  const previousTrackingReads = trackingReads.length
  await device.press('native-home-active-order', 'up')
  await device.visible('native-track-scroll')
  await device.visible(restaurant)
  assert(trackingReads.slice(previousTrackingReads).includes(delivery.tracking_token), 'Home reopened tracking for the most recent delivery')
  await device.open('orders')
  await device.visible('native-orders-scroll')

  await device.press('Account')
  await signInOnAndroid(device, demoBuyerEmail)
  await device.press('Orders')
  await device.visible('native-orders-scroll')
  await device.visible(amount(delivery.total_amount))
  const signedInHistory = historyReads.at(-1)
  assert(signedInHistory?.signedIn && signedInHistory.orders.some(order => order.id === delivery.id), 'Sign-in carried the guest order into the account')
  const linkedBuyer = database.query<{ email: string }, [number]>(
    'SELECT users.email FROM customers JOIN users ON users.id = customers.user_id WHERE customers.id = ?',
  ).get(delivery.customer_id)
  assert.equal(linkedBuyer?.email, demoBuyerEmail, 'The checkout customer was linked to the signed-in account')

  await device.press('Account')
  await device.press('Sign out', 'up')
  await device.visible('Sign in to Tipami')
  await device.press('Orders')
  await device.visible('You have not ordered anything yet.')
  const newGuest = historyReads.at(-1)
  assert(newGuest && !newGuest.signedIn && newGuest.visitor && newGuest.visitor !== originalVisitor, 'Sign-out created a different secure guest')
  assert.equal(newGuest.orders.length, 0, 'The new guest cannot read the previous buyer’s receipts')
  console.log('Android verified guest order history after relaunch, account linking across tabs, and buyer isolation after sign-out.')

  const firstTotal = await openOrderableDiscover('first')
  discoverPhase = 'reset'
  await device.press('native-discover-reset-filters', 'up')
  const unfiltered = await waitFor(() => browseReads.find(read => read.phase === 'reset' && !read.partnersOnly && read.status === 200), 15_000, {
    label: 'Reset filters restored the unfiltered Discover search',
  })
  assert(unfiltered.total && unfiltered.total > firstTotal, 'The reset results include places outside the partner filter')
  await device.press('Orders')
  await device.visible('You have not ordered anything yet.')
  assert.equal(await openOrderableDiscover('retained'), firstTotal, 'The retained Discover tab restored the same partner count')
  console.log('Android verified the shared Home tracking action and the empty Orders action.')
}

try {
  await new Promise<void>((resolve, reject) => transport.once('error', reject).listen(0, '127.0.0.1', resolve))
  const proxy = transport.address()
  assert(proxy && typeof proxy !== 'string')
  await device.adb('reverse', 'tcp:17227', `tcp:${proxy.port}`)
  await device.adb('install', apk)

  if (liveTracking) {
    await device.open(`track?code=${liveTracking.code}`)
    await device.visible('native-track-scroll')
    await device.visible('Ready for pickup')
    liveTracking.note('PASS expectexact Ready for pickup')
    await device.visible('Picked up')
    await Bun.write(resolve(artifactsDirectory, 'tracking-stream.json'), JSON.stringify(await liveTracking.verify(), null, 2))
  }
  else {
    await verifyBuyerJourney()
  }
}
catch (error) {
  // Capture exits before disposing the emulator, even if the UI dump is unavailable.
  const exits = await device.adb('shell', 'dumpsys', 'activity', 'exit-info', packageName).catch(() => undefined)
  await Bun.write(resolve(artifactsDirectory, 'buyer-exits.json'), JSON.stringify({
    available: exits !== undefined,
    exits: androidExitReasons(exits ?? '', packageName),
  }, null, 2))
  const nodes = await device.uiNodes()
  await Bun.write(resolve(artifactsDirectory, 'buyer-ui.json'), JSON.stringify(nodes.map(node => ({
    packageName: node.package,
    id: node['resource-id'],
    label: node.package === packageName && node.class !== 'android.widget.EditText' ? node.text || node['content-desc'] : undefined,
    bounds: node.bounds,
    enabled: node.enabled,
    class: node.class,
    scrollable: node.scrollable,
  })), null, 2))
  if (proxyError)
    throw new Error(`The isolated checkout transport ${proxyError}`, { cause: error })
  throw error
}
finally {
  transport.close()
  try {
    await device.dispose()
  }
  finally {
    await Bun.write(resolve(artifactsDirectory, 'buyer-traffic.json'), JSON.stringify(traffic, null, 2))
    await Bun.write(resolve(artifactsDirectory, 'buyer-discover.json'), JSON.stringify(browseReads, null, 2))
  }
}
