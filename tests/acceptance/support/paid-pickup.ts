import type { MenuOptionsView } from '../../../app/Actions/Merchant/menu-options'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import { buyerSchedule, dish, slug } from './demo-kitchen'
import { signInThroughNativeApi } from './sign-in'

export const pickupDish = 'Reibekuchen'
export const pickupExtra = 'Lachs'
export const pickupExtraLabel = `2× ${pickupExtra}`
export const pickupNote = 'Salmon on the side'
const email = 'customer@tipami.test'
export const inviterEmail = 'nonna@tipami.test'

export async function paidPickup(databasePath: string, origin: string, journey: 'referral' | 'order-support' | 'android-wallet') {
  const { APP_ENV, APP_URL, DB_DATABASE_PATH, RUNNER_TEMP, TIPAMI_IOS_TEST_JOURNEY } = Bun.env
  const android = journey === 'android-wallet'
  assert(APP_ENV === 'development' && APP_URL === origin && RUNNER_TEMP && DB_DATABASE_PATH
    && (android
      ? origin === 'http://localhost:17227' && Bun.env.JOURNEY === 'wallet'
      : origin === 'http://127.0.0.1:17227' && TIPAMI_IOS_TEST_JOURNEY === journey)
    && resolve(databasePath) === resolve(RUNNER_TEMP, android ? 'tipami-android-test.sqlite' : 'tipami-ios-test.sqlite')
    && resolve(DB_DATABASE_PATH) === resolve(databasePath), 'Use the isolated wallet acceptance database')
  const notice = await fetch(origin + '/api/payment/notice')
  assert(notice.ok && (await notice.json()).data.sandbox === true)

  // Only the starting balance and verified referral identities are fixtures.
  // Checkout must capture the balance before the merchant can complete the order.
  using db = new Database(databasePath, { create: false })
  const buyer = db.query<{ id: number, name: string }, [string]>('SELECT id, name FROM users WHERE email = ?').get(email)
  const business = db.query<{ id: number }, [string]>('SELECT id FROM businesses WHERE slug = ? AND is_partner = 1').get(slug)
  assert(buyer && business)
  db.transaction(() => {
    if (journey === 'referral')
      assert.equal(db.query('UPDATE users SET email_verified_at = CURRENT_TIMESTAMP WHERE email IN (?, ?) AND email_verified_at IS NULL').run(email, inviterEmail).changes, 2)
    const address = `account-${buyer.id}@demo.tipami.invalid`
    const customer = db.query<{ id: number }, [string, number]>(
      'SELECT id FROM customers WHERE email = ? AND user_id = ?',
    ).get(address, buyer.id) ?? db.query<{ id: number }, [string, string, string, number]>(
      "INSERT INTO customers (uuid, name, email, user_id, avatar) VALUES (?, ?, ?, ?, '') RETURNING id",
    ).get(crypto.randomUUID(), buyer.name, address, buyer.id)
    assert(customer)
    db.query("INSERT INTO store_credits (uuid, customer_id, business_id, currency, amount_cents) VALUES (?, ?, ?, 'eur', ?)")
      .run(crypto.randomUUID(), customer.id, business.id, 5000)
  })()

  const signIn = (account: string) => signInThroughNativeApi(origin, account, { visitor: crypto.randomUUID().replaceAll('-', '') })
  const api = await signIn(email)
  const merchant = await signIn('laterne@tipami.test')
  const schedule = await buyerSchedule(origin)
  const weekday = new Intl.DateTimeFormat('en', { timeZone: schedule.timeZone, weekday: 'short' }).format(new Date())
  const dayOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday)
  const hours = await merchant.send(`/api/manage/${slug}/hours`, 'POST', { dayOfWeek, isClosed: false, opensAt: 0, closesAt: 1440 })
  assert(hours.ok, 'Open the disposable kitchen through its merchant settings')
  const menu = await api.send(`/api/businesses/${slug}/menu`)
  assert(menu.ok)
  type Option = { id: number, name: string, priceDeltaCents: number }
  type Item = { id: number, name: string, priceCents: number, groups: { options: Option[] }[] }
  const items: Item[] = menu.body.data.sections.flatMap((section: { items: Item[] }) => section.items)
  const referral = journey === 'referral'
  const item = items.find(row => row.name === (referral ? dish : pickupDish))
  assert(item)
  const extra = referral ? undefined : item.groups.flatMap(group => group.options).find(option => option.name === pickupExtra)
  if (!referral) {
    assert(extra && extra.priceDeltaCents > 0, 'Reorder a paid extra from the demo menu')
    const path = `/api/manage/${slug}/items/${item.id}/options`
    const editor = await merchant.send(path)
    assert(editor.ok)
    const { revision, groups } = editor.body.data as MenuOptionsView
    const group = groups.find(group => group.options.some(option => option.id === extra.id))
    assert(group && group.max === 2)
    group.allowsQuantity = true
    const updated = await merchant.send(path, 'POST', { revision, groups })
    assert(updated.ok, 'Enable the second portion through merchant menu settings')
  }
  const line = extra
    ? { productId: item.id, quantity: 2, notes: pickupNote, modifierIds: [extra.id, extra.id] }
    : { productId: item.id, quantity: 4 }
  const draft = { businessSlug: slug, fulfilment: 'pickup', lines: [line], placementKey: crypto.randomUUID() }
  const quote = await api.send('/api/orders/quote', 'POST', draft)
  const total = quote.body?.data?.totalCents
  assert(quote.ok && total > 0 && quote.body.data.walletCreditUsableCents === total, 'The wallet must cover the whole order')
  if (extra)
    assert.equal(quote.body.data.subtotalCents, (item.priceCents + 2 * extra.priceDeltaCents) * line.quantity)
  const placed = await api.send('/api/orders', 'POST', { ...draft, expectedTotalCents: total, walletCreditCents: total })
  assert.equal(placed.status, 201)
  const { orderId, trackingToken } = placed.body.data
  assert(/^[a-f0-9]{24}$/.test(trackingToken))
  assert.equal(placed.body.data.pricing.walletCreditAppliedCents, total)
  assert(Number.isSafeInteger(orderId))
  if (extra) {
    const ticket = await merchant.send(`/api/merchant/${slug}/orders/${orderId}/ticket`)
    assert(ticket.ok)
    assert.deepEqual(ticket.body.data.items[0].modifiers, [`2x ${pickupExtra}`])
    assert.equal(ticket.body.data.items[0].quantity, 2)
  }
  for (const status of ['PROCESSING', 'SHIPPED', 'DELIVERED']) {
    const result = await merchant.send(`/api/merchant/orders/${orderId}/status`, 'POST', { status })
    assert(result.ok, 'Complete the qualifying pickup through the merchant API')
  }
  const choice = extra && {
    productId: item.id,
    optionId: extra.id,
    single: item.priceCents + extra.priceDeltaCents,
    double: item.priceCents + 2 * extra.priceDeltaCents,
  }
  return { buyer: api, orderId, trackingToken, signIn, subtotal: quote.body.data.subtotalCents, choice }
}
