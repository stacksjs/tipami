import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { createNativeApi } from '../../resources/functions/native-api'
import { buyerSchedule, dish, slug } from './android-checkout'

const email = 'customer@tipami.test'
export const inviterEmail = 'nonna@tipami.test'

export async function paidPickup(databasePath: string, origin: string, journey: 'referral' | 'order-support') {
  const { APP_ENV, APP_URL, DB_DATABASE_PATH, RUNNER_TEMP, TIPAMI_IOS_TEST_JOURNEY } = Bun.env
  assert(APP_ENV === 'development' && origin === 'http://127.0.0.1:47227' && APP_URL === origin
    && TIPAMI_IOS_TEST_JOURNEY === journey && RUNNER_TEMP && DB_DATABASE_PATH
    && resolve(databasePath) === resolve(RUNNER_TEMP, 'tipami-ios-test.sqlite')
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

  async function signIn(account: string) {
    const storage = new Map([['tipami.visitor', crypto.randomUUID().replaceAll('-', '')]])
    const client = createNativeApi({
      secureStorage: { get: key => storage.get(key), set: (key, value) => { storage.set(key, value) } },
    }, origin)
    const login = await client.send('/login', 'POST', { email: account, password: DEMO_PASSWORD })
    assert(login.ok && login.body?.access_token, 'Sign in the seeded account')
    await client.saveToken(login.body.access_token)
    return client
  }

  const api = await signIn(email)
  const merchant = await signIn('laterne@tipami.test')
  const schedule = await buyerSchedule(origin)
  const weekday = new Intl.DateTimeFormat('en', { timeZone: schedule.timeZone, weekday: 'short' }).format(new Date())
  const dayOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday)
  const hours = await merchant.send(`/api/manage/${slug}/hours`, 'POST', { dayOfWeek, isClosed: false, opensAt: 0, closesAt: 1440 })
  assert(hours.ok, 'Open the disposable kitchen through its merchant settings')
  const menu = await api.send(`/api/businesses/${slug}/menu`)
  assert(menu.ok)
  const item = menu.body?.data?.sections.flatMap((section: { items: { id: number, name: string }[] }) => section.items)
    .find((row: { name: string }) => row.name === dish) as { id: number } | undefined
  assert(item)
  const draft = { businessSlug: slug, fulfilment: 'pickup', lines: [{ productId: item.id, quantity: journey === 'referral' ? 4 : 2 }], placementKey: crypto.randomUUID() }
  const quote = await api.send('/api/orders/quote', 'POST', draft)
  const total = quote.body?.data?.totalCents
  assert(quote.ok && total > 0 && quote.body.data.walletCreditUsableCents === total, 'The wallet must cover the whole order')
  const placed = await api.send('/api/orders', 'POST', { ...draft, expectedTotalCents: total, walletCreditCents: total })
  assert.equal(placed.status, 201)
  const { orderId, trackingToken } = placed.body.data
  assert(/^[a-f0-9]{24}$/.test(trackingToken))
  assert.equal(placed.body.data.pricing.walletCreditAppliedCents, total)
  assert(Number.isSafeInteger(orderId))
  for (const status of ['PROCESSING', 'SHIPPED', 'DELIVERED']) {
    const result = await merchant.send(`/api/merchant/orders/${orderId}/status`, 'POST', { status })
    assert(result.ok, 'Complete the qualifying pickup through the merchant API')
  }
  return { buyer: api, orderId, trackingToken, signIn }
}
