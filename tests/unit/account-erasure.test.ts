import type { MembershipStripe } from '../../app/Actions/Loyalty/membership-pass'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Auth, createToken, register } from '@stacksjs/auth'
import { db } from '@stacksjs/database/runtime'
import { loadGdprModels, resolveGdprPlan } from '@stacksjs/orm'
import { route } from '@stacksjs/router'
import { Storage } from '@stacksjs/storage'
import { endPaidPlans } from '../../app/Actions/Account/close-account'
import { HOLDS_NOTHING_PERSONAL } from '../../app/Actions/Account/personal-tables'
import { personalTables } from '../../app/Queries/Account/personal-tables'
import { loadApiRoutes } from '../support/api-routes'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'
import { seedCustomer, seedMarketAndBusiness } from '../support/fixtures'

/** Deleting an account, and downloading what is held about it. */

const database = refreshDatabase({ auth: true })
beforeAll(loadApiRoutes)

const anOrder = (values: Record<string, unknown>) => ({ uuid: crypto.randomUUID(), total_amount: 2000, currency: 'usd', order_type: 'DELIVERY', ...values })
const PASSWORD = 'a-long-enough-password'
const SECRETS = ['Maya Okafor', 'maya@gmx.de', '+13105550123', 'Hidden Lane 7', 'gate code 4471', 'my allergy is severe', 'Ring twice', 'For Mum']

async function person(email = 'maya@gmx.de') {
  if (!database.connection().query('SELECT 1 FROM oauth_clients').get())
    database.seed('oauth_clients', [{ name: 'Personal Access Client', secret: 'test', provider: 'users', redirect: '', personal_access_client: 1, password_client: 0, revoked: 0 }])
  await register({ name: 'Maya Okafor', email, password: PASSWORD } as never)
  const user = await db.selectFrom('users').where('email', '=', email).select(['id']).executeTakeFirstOrThrow() as { id: number }
  await db.updateTable('users').set({ email_verified_at: '2026-01-01 00:00:00' } as never).where('id', '=', user.id).execute()
  const session: any = await createToken(Number(user.id), 'test', ['*'])
  return { userId: Number(user.id), token: String(session.plainTextToken ?? session.plainText ?? session.token), customerId: await seedCustomer(email, Number(user.id), 'Maya Okafor') }
}

async function ask(method: string, path: string, token: string, body?: unknown) {
  const csrf = 'test-csrf-token-0123456789abcdef'
  const answer = await route.handleRequest(new Request(`http://localhost${path}`, {
    method,
    headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json', 'x-csrf-token': csrf, 'cookie': `X-CSRF-Token=${csrf}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }))
  return { status: answer.status, body: await answer.json().catch(() => null) as any }
}

/** Something personal in every corner the app keeps it. */
async function aLifeOnTipami(who: { userId: number, customerId: number }) {
  const { businessId } = seedMarketAndBusiness(database, `shop-${who.userId}`, { is_partner: 1 })
  const uuid = () => crypto.randomUUID()
  const [orderId] = database.seed('orders', [anOrder({
    business_id: businessId, customer_id: who.customerId, status: 'DELIVERED', delivery_address: 'Hidden Lane 7', delivery_latitude: 34.1, delivery_longitude: -118.2,
    delivery_instructions: 'gate code 4471', contact_phone: '+13105550123', special_instructions: 'my allergy is severe', gift_recipient: 'For Mum', tracking_token: `token-${who.userId}`,
  })])
  database.seed('addresses', [{ uuid: uuid(), customer_id: who.customerId, label: 'Home', line: 'Hidden Lane 7', notes: 'Ring twice' }])
  database.seed('delivery_stops', [{ uuid: uuid(), order_id: orderId, sequence: 1, status: 'completed', address: 'Hidden Lane 7', recipient_name: 'Maya Okafor', recipient_phone: '+13105550123', type: 'dropoff' }])
  database.seed('order_messages', [{ uuid: uuid(), order_id: orderId, sender: 'buyer', body: 'gate code 4471' }])
  database.seed('kitchen_messages', [{ uuid: uuid(), order_id: orderId, sender: 'buyer', body: 'my allergy is severe' }])
  const path = `private/orders/${uuid()}.jpg`
  await Storage.put(path, new Uint8Array([1]))
  database.seed('order_photos', [{ uuid: uuid(), order_id: orderId, kind: 'instruction', uploader: 'buyer', path, mime: 'image/jpeg' }])
  const [reviewId] = database.seed('business_reviews', [{ uuid: uuid(), business_id: businessId, customer_id: who.customerId, order_id: orderId, rating: 5, title: 'By Maya Okafor', body: 'my allergy is severe', is_published: 1 }])
  database.seed('review_photos', [{ uuid: uuid(), business_review_id: reviewId, url: '/x', position: 1, storage_path: '' }])
  database.seed('table_reservations', [{ uuid: uuid(), business_id: businessId, customer_id: who.customerId, guest_name: 'Maya Okafor', guest_phone: '+13105550123', party_size: 2, reserved_date: '2099-01-01', time_slot: '18:00', status: 'confirmed', confirmation_code: `C${who.userId}` }])
  database.seed('waitlist_entries', [{ uuid: uuid(), business_id: businessId, customer_id: who.customerId, guest_name: 'Maya Okafor', contact_phone: '+13105550123', party_size: 2, quoted_wait_minutes: 10, status: 'waiting' }])
  database.seed('place_questions', [{ business_id: businessId, user_id: who.userId, body: 'my allergy is severe, is it safe?' }])
  database.seed('place_checkins', [{ business_id: businessId, user_id: who.userId, dish_name: 'Ramen', note: 'For Mum', created_at: '2026-12-01 10:00:00' }])
  database.seed('claims', [{ uuid: uuid(), business_id: businessId, status: 'pending', claimant_name: 'Maya Okafor', claimant_email: 'Maya@gmx.de', message: 'Hidden Lane 7' }])
  database.seed('group_orders', [{ uuid: uuid(), code: `G${who.userId}`, host_name: 'Maya Okafor', status: 'ordered', business_id: businessId, customer_id: who.customerId, payment_mode: 'host' }])
  return { businessId, orderId: orderId!, path }
}

/** Every text value in the database, except the framework's log of the erasure itself. */
function everythingStored(): string {
  const connection = database.connection()
  const tables = connection.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>
  return tables.map(({ name }) => `${name} ${JSON.stringify(connection.query(`SELECT * FROM "${name}"`).all())}`).join('\n')
}

describe('deleting an account', () => {
  const stored: string[] = []
  afterEach(async () => {
    for (const path of stored.splice(0))
      await Storage.delete(path).catch(() => {})
  })

  test('leaves nothing that names the person, anywhere, and keeps the order for the books', async () => {
    const maya = await person()
    const life = await aLifeOnTipami(maya)
    stored.push(life.path)
    expect(SECRETS.filter(secret => !everythingStored().includes(secret))).toEqual([])

    const answer = await ask('DELETE', '/account', maya.token, { password: PASSWORD })
    expect(answer).toMatchObject({ status: 200, body: { deleted: true } })

    const left = everythingStored().split('\n').flatMap(line => SECRETS.filter(secret => line.toLowerCase().includes(secret.toLowerCase())).map(secret => `${line.split(' ')[0]}: ${secret}`))
    expect(left).toEqual([])
    assertDatabaseHas('orders', { id: life.orderId, status: 'DELIVERED', delivery_address: null, tracking_token: null })
    assertDatabaseHas('table_reservations', { status: 'cancelled' })
    assertDatabaseHas('waitlist_entries', { status: 'cancelled' })
    assertDatabaseCount('addresses', 0)
    expect(await Storage.exists(life.path)).toBe(false)
    expect((await ask('GET', '/account/export', maya.token)).status).toBe(401)
    expect(await Auth.login({ email: 'maya@gmx.de', password: PASSWORD })).toBeFalsy()
  })

  test('touches nobody else', async () => {
    const maya = await person()
    const noor = await person('noor@gmx.de')
    const mine = await aLifeOnTipami(maya)
    const theirs = await aLifeOnTipami(noor)
    stored.push(mine.path, theirs.path)
    expect((await ask('DELETE', '/account', maya.token, { password: PASSWORD })).status).toBe(200)
    assertDatabaseHas('orders', { id: theirs.orderId, delivery_address: 'Hidden Lane 7' })
    assertDatabaseHas('users', { id: noor.userId, email: 'noor@gmx.de' })
    assertDatabaseCount('addresses', 1)
    assertDatabaseCount('place_checkins', 1)
    expect(await Storage.exists(theirs.path)).toBe(true)
  })

  test('needs the password, and waits for an order on its way', async () => {
    const maya = await person()
    const { businessId } = seedMarketAndBusiness(database, 'busy', { is_partner: 1 })
    expect(await ask('DELETE', '/account', maya.token, { password: 'not-it-at-all' })).toMatchObject({ status: 403, body: { code: 'wrong_password' } })
    const [orderId] = database.seed('orders', [anOrder({ business_id: businessId, customer_id: maya.customerId, status: 'PROCESSING' })])
    expect(await ask('DELETE', '/account', maya.token, { password: PASSWORD })).toMatchObject({ status: 409, body: { code: 'open_order' } })
    assertDatabaseHas('users', { id: maya.userId, email: 'maya@gmx.de' })
    await db.updateTable('orders').set({ status: 'DELIVERED' } as never).where('id', '=', orderId!).execute()
    expect((await ask('DELETE', '/account', maya.token, { password: PASSWORD })).status).toBe(200)
  })

  test('is refused to a restaurant\'s only owner and to the shared demo logins', async () => {
    const maya = await person()
    const [teamId] = database.seed('teams', [{ name: 'Maya\'s place' }])
    database.seed('team_members', [{ uuid: crypto.randomUUID(), team_id: teamId, user_id: maya.userId, role: 'owner', status: 'active' }])
    seedMarketAndBusiness(database, 'owned', { is_partner: 1, team_id: teamId })
    expect(await ask('DELETE', '/account', maya.token, { password: PASSWORD })).toMatchObject({ status: 409, body: { code: 'only_owner' } })

    // An owner who can no longer sign in is nobody to leave it to.
    const gone = await person('gone@gmx.de')
    database.seed('team_members', [{ uuid: crypto.randomUUID(), team_id: teamId, user_id: gone.userId, role: 'owner', status: 'active' }])
    await db.updateTable('users').set({ disabled_at: '2026-01-01 00:00:00' } as never).where('id', '=', gone.userId).execute()
    expect(await ask('DELETE', '/account', maya.token, { password: PASSWORD })).toMatchObject({ status: 409, body: { code: 'only_owner' } })

    const demo = await person('someone@tipami.test')
    expect((await ask('DELETE', '/account', demo.token, { password: PASSWORD })).status).toBe(403)
    assertDatabaseHas('users', { id: demo.userId, email: 'someone@tipami.test' })
  })
})

test('a refusal comes before anything is ended', async () => {
  const maya = await person()
  const noor = await person('noor@gmx.de')
  database.seed('membership_passes', [{ uuid: crypto.randomUUID(), user_id: maya.userId, customer_id: maya.customerId, plan_code: 'coop', status: 'active', currency: 'usd', monthly_cents: 999, waive_service_fee: 1, waive_priority_fee: 1 }])
  // A team without a restaurant yet, with somebody else in it.
  const [teamId] = database.seed('teams', [{ name: 'Not open yet' }])
  database.seed('team_members', [
    { uuid: crypto.randomUUID(), team_id: teamId, user_id: maya.userId, role: 'owner', status: 'active' },
    { uuid: crypto.randomUUID(), team_id: teamId, user_id: noor.userId, role: 'member', status: 'active' },
  ])
  expect(await ask('DELETE', '/account', maya.token, { password: PASSWORD })).toMatchObject({ status: 409, body: { code: 'only_owner' } })
  const limited: any = await createToken(maya.userId, 'limited', ['orders:read'])
  expect((await ask('DELETE', '/account', String(limited.plainTextToken ?? limited.plainText ?? limited.token), { password: PASSWORD })).status).toBe(403)
  assertDatabaseHas('membership_passes', { status: 'active' })
})

test('waits for a farm box that is paid for and not packed yet', async () => {
  const maya = await person()
  const { businessId } = seedMarketAndBusiness(database, 'hof', { is_partner: 1, type: 'farm' })
  const [planId] = database.seed('csa_plans', [factory.csaPlan({ business_id: businessId })])
  const [shareId] = database.seed('csa_subscriptions', [{ uuid: crypto.randomUUID(), csa_plan_id: planId, customer_id: maya.customerId, status: 'active', fulfilment: 'pickup', next_box_at: '2026-12-30' }])
  database.seed('csa_invoices', [{ uuid: crypto.randomUUID(), csa_subscription_id: shareId, stripe_invoice_id: 'in_paid', amount_cents: 2500, currency: 'USD', period_start: 1, period_end: 2, paid_at: 1 }])
  expect(await ask('DELETE', '/account', maya.token, { password: PASSWORD })).toMatchObject({ status: 409, body: { code: 'paid_box' } })
  assertDatabaseHas('csa_subscriptions', { status: 'active' })
  await db.updateTable('businesses').set({ is_partner: 0 } as never).where('id', '=', businessId).execute()
  expect((await ask('DELETE', '/account', maya.token, { password: PASSWORD })).status).toBe(200)
})

describe('paid plans of a deleted account', () => {
  async function withPass() {
    const maya = await person()
    database.seed('membership_passes', [{ uuid: crypto.randomUUID(), user_id: maya.userId, customer_id: maya.customerId, plan_code: 'coop', status: 'active', currency: 'usd', monthly_cents: 999, waive_service_fee: 1, waive_priority_fee: 1, stripe_subscription_id: 'sub_test' }])
    return maya
  }
  const provider = (cancelNow: MembershipStripe['cancelNow']) => ({ retrieveSubscription: async () => ({ status: 'active' }), cancelNow }) as unknown as MembershipStripe

  test('end at Stripe at once', async () => {
    const maya = await withPass()
    const ended: string[] = []
    expect(await endPaidPlans(maya.userId, provider(async (id) => {
      ended.push(id)
      return {} as never
    }))).toBe(true)
    expect(ended).toEqual(['sub_test'])
    assertDatabaseHas('membership_passes', { status: 'cancelled' })
  })

  test('a payment page left open is closed, and one just paid stops the deletion', async () => {
    const maya = await person()
    const pending = () => database.seed('membership_passes', [{ uuid: crypto.randomUUID(), user_id: maya.userId, customer_id: maya.customerId, plan_code: 'coop', status: 'pending', currency: 'usd', monthly_cents: 999, waive_service_fee: 1, waive_priority_fee: 1, stripe_checkout_id: 'cs_open' }])
    const expired: string[] = []
    const checkout = (status: string, expire = async (id: string) => { expired.push(id) }) =>
      ({ retrieveCheckout: async () => ({ status }), expireCheckout: expire }) as unknown as MembershipStripe
    pending()
    expect(await endPaidPlans(maya.userId, checkout('complete'))).toBe(false)
    expect(await endPaidPlans(maya.userId, checkout('open', async () => { throw new Error('already paid') }))).toBe(false)
    assertDatabaseHas('membership_passes', { status: 'pending' })
    expect(await endPaidPlans(maya.userId, checkout('open'))).toBe(true)
    expect(expired).toEqual(['cs_open'])
    expect(database.connection().query(`SELECT COUNT(*) AS pending FROM membership_passes WHERE status = 'pending'`).get()).toEqual({ pending: 0 })
  })

  test('stay when somebody who signs in with Google cannot confirm', async () => {
    const maya = await withPass()
    database.seed('social_accounts', [{ user_id: maya.userId, provider: 'google', provider_user_id: 'g-1' }])
    expect(await ask('DELETE', '/account', maya.token, { password: 'a-guess-at-it' })).toMatchObject({ status: 409, body: { code: 'no_password' } })
    assertDatabaseHas('membership_passes', { status: 'active' })
    assertDatabaseHas('users', { id: maya.userId, email: 'maya@gmx.de' })
  })

  test('keep the account when Stripe cannot be told', async () => {
    const maya = await withPass()
    expect(await endPaidPlans(maya.userId, provider(async () => { throw new Error('offline') }))).toBe(false)
    assertDatabaseHas('membership_passes', { status: 'active' })
  })
})

test('the download holds what was given, including tables without a model, and no secrets', async () => {
  const maya = await person()
  const life = await aLifeOnTipami(maya)
  await Storage.delete(life.path)
  const { status, body } = await ask('GET', '/account/export', maya.token)
  expect(status).toBe(200)
  const text = JSON.stringify(body)
  expect(SECRETS.filter(secret => !text.includes(secret))).toEqual([])
  expect(body.more.table_reservations).toHaveLength(1)
  expect(text).not.toContain(`token-${maya.userId}`)
  expect(text).not.toMatch(/\$argon|\$2[aby]\$/)
})

test('every table that can name a person says what erasure does to it', async () => {
  const plan = resolveGdprPlan(await loadGdprModels())
  expect(plan.problems).toEqual([])
  const declared = new Set(plan.models.filter(model => model.subject).map(model => model.table))
  // Credentials and sessions go with the account's own row, in the framework's action.
  const framework = /^(?:auth_|oauth_|passkey|password_|webauthn|two_factor_|remember_tokens|email_verifications|user_roles|user_permissions|security_events|model_audits|requests$)/
  const tables = database.connection().query(`
    SELECT DISTINCT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
    WHERE m.type = 'table' AND (c.name IN ('user_id', 'customer_id', 'courier_id') OR c.name LIKE '%email%' OR c.name LIKE '%phone%' OR c.name LIKE '%address%' OR c.name LIKE '%guest%')
    ORDER BY m.name
  `).all() as Array<{ name: string }>
  const personal = personalTables(1)
  const undecided = tables.map(row => row.name).filter(name => !declared.has(name) && !framework.test(name) && !(name in personal) && !HOLDS_NOTHING_PERSONAL.has(name))
  expect(undecided).toEqual([])
})
