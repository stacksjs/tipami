import { describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { route } from '@stacksjs/router'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { demoKitchenRoster, seedDemoKitchenAccess } from '../../app/Actions/Merchant/demo-kitchen-access'
import { viewerFor } from '../../app/Actions/Account/access'
import type { MerchantConnectProvider } from '../../app/Actions/Payment/merchant-connect'
import { merchantConnectAccess, merchantConnectStatus, startMerchantConnect } from '../../app/Actions/Payment/merchant-connect'
import { assertDatabaseCount, assertDatabaseHas, factory } from '../support/database'
import { routeHarness } from '../support/route-harness'

/** A restaurant's own routes: its board, menu, hours, tables, staff and Stripe onboarding, and what the routes refuse to anyone outside its team. */

const { database, get, post, testAt, seedShop, shopWithADish, signIn, connectedShop } = routeHarness()

describe('waitlist visibility', () => {
  test('returns only the count in public and guards the merchant queue', async () => {
    const { businessId } = seedShop({ offers_dine_in: 1, accepts_waitlist: 1 })
    database.seed('waitlist_entries', [
      { uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Test waiting party', party_size: 2, status: 'waiting' },
      { uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Test seated party', party_size: 3, status: 'seated' },
    ])

    const publicStatus = await get('/businesses/a-shop/waitlist')
    expect(publicStatus.status).toBe(200)
    expect(publicStatus.body.data).toEqual({ acceptsWaitlist: true, partyCount: 1 })
    expect((await get('/merchant/a-shop/waitlist')).status).toBe(401)
  })
})

describe('merchants over HTTP', () => {
  test('only staff with access to a business board can register that business’s push device', async () => {
    const [teamId] = database.seed('teams', [{ name: 'Push Kitchen', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId })
    const memberEmail = 'push-member@example.invalid'
    const member = { authorization: `Bearer ${await signIn(['merchant'], memberEmail)}` }
    const memberId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(memberEmail)!.id
    database.seed('team_members', [{ team_id: teamId, user_id: memberId, role: 'member', status: 'active' }])
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const observerEmail = 'push-observer@example.invalid'
    const observer = { authorization: `Bearer ${await signIn([], observerEmail)}` }
    const observerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(observerEmail)!.id
    database.seed('team_members', [{ team_id: teamId, user_id: observerId, role: 'member', status: 'active' }])
    const body = { businessId, platform: 'android', token: 'sandbox-kitchen-device-token' }

    expect((await post('/push/register', body)).status).toBe(401)
    expect((await post('/push/register', body, outsider)).status).toBe(403)
    expect((await post('/push/register', body, observer)).status).toBe(403)
    expect((await post('/push/register', { ...body, businessId: 1.5 }, member)).status).toBe(422)
    assertDatabaseCount('push_devices', 0)

    expect((await post('/push/register', { ...body, businessId: String(businessId) }, member)).status).toBe(200)
    assertDatabaseHas('push_devices', { user_id: memberId, token: body.token, platform: 'android', active: 1 })
    assertDatabaseHas('push_device_kitchens', { business_id: businessId })
    // Asked for with one that is not theirs, only their own rings.
    expect(await post('/push/register', { ...body, businessId: undefined, businessIds: [businessId, 999_999] }, member)).toMatchObject({ status: 200, body: { data: { businessIds: [businessId] } } })
    assertDatabaseCount('push_device_kitchens', 1)

    const guestDevice = { platform: 'android', token: 'sandbox-guest-device-token' }
    expect((await post('/push/register', guestDevice, { 'x-visitor': 'guestdevicefixture123' })).status).toBe(200)
    assertDatabaseHas('push_devices', { user_id: null, token: guestDevice.token, platform: 'android', active: 1 })
    const guest = database.connection().query<{ customer_id: number }, [string]>('SELECT customer_id FROM push_devices WHERE token = ?').get(guestDevice.token)
    expect(guest?.customer_id).toBeGreaterThan(0)
  })

  test('only the owning team owner may onboard a merchant to Stripe', async () => {
    const { owner, teamId } = await connectedShop()
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const manager = { authorization: `Bearer ${await signIn(['merchant'], 'connect-manager@example.invalid')}` }
    const managerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?')
      .get('connect-manager@example.invalid')!.id
    database.seed('team_members', [{ team_id: teamId, user_id: managerId, role: 'admin', status: 'active' }])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = '/manage/a-shop/stripe-connect'
    const onboarding = `${path}/onboarding`

    expect((await get(path)).status).toBe(401)
    expect((await post(onboarding, {})).status).toBe(401)
    for (const user of [outsider, manager]) {
      expect((await get(path, user)).status).toBe(403)
      expect((await post(onboarding, {}, user)).status).toBe(403)
    }
    expect((await get(path, admin)).body.data).toEqual({ state: 'disabled', connected: false, canOnboard: false })
    expect((await post(onboarding, {}, admin)).status).toBe(403)
    expect((await get(path, owner)).body.data).toEqual({ state: 'disabled', connected: false, canOnboard: true })
    expect((await post(onboarding, {}, owner)).body.code).toBe('disabled')
    assertDatabaseCount('business_connect_accounts', 0)
  })

  test.each([['los-angeles', 'US'], ['nordrhein-westfalen', 'DE']] as const)('retries Stripe onboarding and checks provider readiness in %s', async (market, country) => {
    const { merchant, businessId, uuid } = await connectedShop(market)
    const originalOrigin = config.app.url
    config.app.url = 'https://tipami.example.invalid'
    try {
      type Account = Awaited<ReturnType<MerchantConnectProvider['retrieve']>>
      let account: Account | undefined
      const accountKeys: string[] = []
      const links: Parameters<MerchantConnectProvider['onboardingLink']>[0][] = []
      let rejectCreate = true
      let rejectLink = true
      let linkUrl = 'https://accounts.stripe.com/r/fixture'
      const provider: MerchantConnectProvider = {
        create: async (params, key) => {
          accountKeys.push(key)
          expect(params).toMatchObject({
            dashboard: 'express',
            contact_email: 'connect-owner@example.invalid',
            identity: { country: country.toLowerCase() },
            defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
            configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
            metadata: { tipamiBusiness: uuid, tipamiConnect: key },
          })
          if (country === 'DE')
            expect(params.configuration?.merchant?.capabilities?.card_payments?.requested).toBe(true)
          else
            expect(params.configuration?.merchant).toBeUndefined()
          if (rejectCreate)
            throw new Error('Provider did not return the created account')
          account = {
            id: 'acct_tipamifixture1', livemode: false, closed: false, identity: { country },
            metadata: { tipamiBusiness: uuid, tipamiConnect: key },
          }
          return account
        },
        retrieve: async (id) => {
          expect(id).toBe(account?.id)
          return account!
        },
        onboardingLink: async (params) => {
          links.push(params)
          assertDatabaseHas('business_connect_accounts', {
            business_id: businessId,
            stripe_account_id: account!.id,
            onboarding_contact_email: null,
          })
          if (rejectLink)
            throw new Error('Provider did not return a link')
          return { url: linkUrl, account: account!.id, livemode: false }
        },
      }
      const loadProvider = async () => provider
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'new', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'missing' })
      assertDatabaseCount('business_connect_accounts', 0)
      expect(await startMerchantConnect(merchant, false, loadProvider)).toEqual({ reason: 'unavailable' })
      assertDatabaseCount('business_connect_accounts', 1)
      assertDatabaseHas('business_connect_accounts', { business_id: businessId, onboarding_contact_email: 'connect-owner@example.invalid' })
      database.connection().query('UPDATE users SET email = ? WHERE id = ?').run('renamed-owner@example.invalid', merchant.viewerId)
      const renamedOwner = await merchantConnectAccess(await viewerFor(merchant.viewerId), 'a-shop')
      expect(renamedOwner?.contactEmail).toBe('renamed-owner@example.invalid')
      rejectCreate = false
      expect(await startMerchantConnect(renamedOwner!, false, loadProvider)).toEqual({ reason: 'unavailable' })
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'onboarding', connected: true })

      rejectLink = false
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({
        data: { state: 'onboarding', url: 'https://accounts.stripe.com/r/fixture' },
      })
      expect(accountKeys).toEqual([accountKeys[0]!, accountKeys[0]!])
      expect(links).toEqual([links[0]!, links[0]!])
      expect(links[0]).toMatchObject({
        account: account!.id,
        use_case: {
          type: 'account_onboarding',
          account_onboarding: {
            return_url: 'https://tipami.example.invalid/manage?business=a-shop&connect=return#stripe-connect',
            refresh_url: 'https://tipami.example.invalid/manage?business=a-shop&connect=refresh#stripe-connect',
          },
        },
      })
      linkUrl = 'https://connect.stripe.com/setup/c/fixture'
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ data: { state: 'onboarding', url: linkUrl } })
      for (const host of ['accounts.stripe.com', 'connect.stripe.com']) {
        linkUrl = `https://${host}.example.invalid/r/fixture`
        expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      }
      account = { ...account!, livemode: true }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'review', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      account = {
        ...account!, livemode: false,
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active', status_details: [] } } } } },
      }
      if (country === 'DE') {
        expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'onboarding', connected: true })
        account.configuration!.merchant = { capabilities: { card_payments: { status: 'active', status_details: [] } } }
      }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'ready', connected: true })
      expect(await startMerchantConnect(merchant, false, loadProvider)).toEqual({ data: { state: 'ready' } })
      account = { ...account, closed: true }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'review', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      account = {
        ...account, closed: false,
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'unsupported', status_details: [] } } } } },
      }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'review', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      expect(links).toHaveLength(5)
    }
    finally {
      config.app.url = originalOrigin
    }
  })

  test('a provisioned demo kitchen signs in to its own board and keeps existing accounts and shared teams untouched', async () => {
    const { Auth, createBqbRbacStore, setRbacStore } = await import('@stacksjs/auth')
    setRbacStore(createBqbRbacStore())
    database.seed('roles', [{ name: 'kitchen', guard_name: 'web', description: '' }])
    const { marketId } = seedShop()
    const [team, shared, collision] = database.seed('teams', ['Kitchen', 'Shared', 'Collision'].map(name => ({ name })))
    const slug = 'bergischer-kaffeegarten'
    const other = 'kaffeehaus-nordbahn'
    const taken = 'baeckerei-morgenrot'
    database.seed('businesses', [
      { slug, team_id: team },
      { slug: other, team_id: shared },
      { slug: 'shared-other-business', team_id: shared },
      { slug: taken, team_id: collision },
    ].map(values => factory.business({ source: 'partner', market_id: marketId, is_partner: 1, offers_pickup: 1, ...values })))
    const collisionToken = await signIn(['customer'], `kitchen-${taken}@tipami.test`)
    const operator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const password = crypto.randomUUID() + crypto.randomUUID()
    const hash = await Bun.password.hash(password, { algorithm: 'bcrypt', cost: 12 })
    const roster = demoKitchenRoster(JSON.stringify({ [slug]: hash, [other]: hash, [taken]: hash }))
    expect(() => demoKitchenRoster(JSON.stringify({ [slug]: password }))).toThrow('invalid bcrypt hash')
    expect(() => demoKitchenRoster(JSON.stringify({ 'a-shop': hash }))).toThrow('unknown partner')
    expect(await seedDemoKitchenAccess(roster)).toEqual({ created: 1, skipped: 2 })
    expect(await seedDemoKitchenAccess(roster)).toEqual({ created: 0, skipped: 2 })

    const session = await Auth.login({ email: `kitchen-${slug}@tipami.test`, password })
    expect(session?.token).toEqual(expect.any(String))
    const kitchen = { authorization: `Bearer ${session?.token}` }
    expect((await get('/me', kitchen)).body.data.surfaces).toEqual([
      { key: 'kitchen', href: `/kitchen?business=${slug}`, businessSlug: slug },
    ])
    expect((await get(`/merchant/${slug}/board`, kitchen)).status).toBe(200)
    expect((await get(`/merchant/${other}/board`, kitchen)).status).toBe(403)
    expect((await get(`/merchant/${taken}/board`, { authorization: `Bearer ${collisionToken}` })).status).toBe(403)
    expect((await get(`/admin/listings?q=${slug}`, operator)).body.data).toMatchObject([{ kitchenAccess: 'ready' }])
  })

  // Early on a Tuesday (UTC): the timed section opens at 10:00 on Wednesday.
  testAt(new Date('2026-12-15T08:00:00Z'), 'a merchant publishes timed section and dish menus without changing a shared section for another restaurant', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const [sectionId] = database.seed('categories', [{ name: 'Breakfast', slug: 'breakfast', display_order: 1, is_active: 1 }])
    const { businessId, productId } = shopWithADish({ team_id: teamId }, { category_id: sectionId })
    const [otherBusiness] = database.seed('businesses', [factory.business({ slug: 'other-menu-shop', is_partner: 1 })])
    const [otherProduct] = database.seed('products', [factory.product({ business_id: otherBusiness, category_id: sectionId })])
    const owner = { authorization: `Bearer ${await signIn(['merchant'], 'menu-hours-owner@example.invalid')}` }
    const ownerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get('menu-hours-owner@example.invalid')!.id
    database.seed('team_members', [{ team_id: teamId, user_id: ownerId, role: 'owner' }])
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const editor = '/manage/a-shop/menu-availability'
    const menu = '/businesses/a-shop/menu'
    const buyer = { 'x-visitor': 'timedmenubuyer123456789' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const nextDay = new Date(Date.now() + 86_400_000)
    nextDay.setUTCHours(11, 0, 0, 0)
    const weekday = nextDay.getUTCDay()
    database.connection().query("UPDATE markets SET timezone = 'UTC' WHERE id = (SELECT market_id FROM businesses WHERE id = ?)").run(businessId)
    database.seed('business_hours', [0, 1, 2, 3, 4, 5, 6].map(day_of_week => ({
      uuid: crypto.randomUUID(), business_id: businessId, day_of_week, opens_at: 0, closes_at: 1440, is_closed: 0,
    })))

    expect((await get(editor, outsider)).status).toBe(403)
    const { data } = (await get(editor, owner)).body
    const section = data.targets.find((target: { scope: string }) => target.scope === 'section')
    const item = data.targets.find((target: { scope: string }) => target.scope === 'item')
    const sectionWindow = { dayOfWeek: weekday, opensAt: 600, closesAt: 720 }
    const itemWindow = { dayOfWeek: weekday, opensAt: 660, closesAt: 750 }

    expect(await post(editor, { ...section, windows: [sectionWindow] }, outsider)).toMatchObject({ status: 403 })
    expect(await post(editor, { ...item, id: otherProduct, windows: [itemWindow] }, owner)).toMatchObject({ status: 404 })
    expect(await post(editor, { ...section, windows: [{ ...sectionWindow, closesAt: 600 }] }, owner))
      .toMatchObject({ status: 422, body: { code: 'invalid' } })
    expect(await post(editor, { ...section, windows: [sectionWindow] }, owner)).toMatchObject({ status: 200 })
    const saved = await post(editor, { ...item, windows: [itemWindow] }, owner)
    expect(saved).toMatchObject({ status: 200, body: { data: { windows: [itemWindow] } } })
    expect(await post(editor, { ...item, windows: [itemWindow] }, owner)).toEqual(saved)
    expect(await post(editor, { ...item, windows: [] }, owner)).toMatchObject({ status: 409, body: { target: { windows: [itemWindow] } } })

    expect((await get(menu)).body.data.sections[0].items[0]).toMatchObject({ timed: true, availableAtMenuTime: false })
    expect((await get('/businesses/a-shop')).body.data.menu[0].items[0]).toMatchObject({ timed: true, availableAtMenuTime: false })
    expect((await get('/businesses/other-menu-shop/menu')).body.data.sections[0].items[0]).toMatchObject({ timed: false, availableAtMenuTime: true })
    expect(await get(menu + '?scheduledFor=bad')).toMatchObject({ status: 422 })
    expect(await post('/orders/quote', order, buyer)).toMatchObject({ status: 422, body: { code: 'menu_item_time_unavailable' } })
    expect(await post('/orders', order, buyer)).toMatchObject({ status: 422, body: { code: 'menu_item_time_unavailable' } })

    const scheduledFor = nextDay.toISOString()
    expect((await get(menu + '?scheduledFor=' + encodeURIComponent(scheduledFor))).body.data.sections[0].items[0])
      .toMatchObject({ timed: true, availableAtMenuTime: true })
    expect(await post('/orders/quote', { ...order, scheduledFor }, buyer)).toMatchObject({ status: 200 })
    expect(await post('/orders', { ...order, scheduledFor }, buyer)).toMatchObject({ status: 201, body: { data: { scheduledFor } } })
    const beyondSection = new Date(nextDay.valueOf() + 3_600_000).toISOString()
    expect((await get(menu + '?scheduledFor=' + encodeURIComponent(beyondSection))).body.data.sections[0].items[0])
      .toMatchObject({ timed: true, availableAtMenuTime: false })
    expect(await post('/orders', { ...order, scheduledFor: beyondSection }, buyer))
      .toMatchObject({ status: 422, body: { code: 'menu_item_time_unavailable' } })
    assertDatabaseCount('orders', 1)

    expect(await post(editor, { ...saved.body.data, windows: [] }, owner)).toMatchObject({ status: 200 })
    assertDatabaseCount('menu_availabilities', 1)
  })

  test('a merchant edits split hours atomically and stale or overlapping edits leave the schedule intact', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'], 'hours-owner@example.invalid')}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const [night, allDay] = database.seed('business_hours', [
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 0, opens_at: 1320, closes_at: 120, is_closed: 0 },
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 2, opens_at: 0, closes_at: 1440, is_closed: 0 },
    ])
    const path = '/manage/a-shop'
    const readDay = async (number: number) => (await get(path, merchant)).body.data.hours.find((day: { dayOfWeek: number }) => day.dayOfWeek === number)
    const write = (draft: unknown) => post(`${path}/hours`, draft, merchant)
    const intervals = [{ opensAt: 660, closesAt: 840 }, { opensAt: 1020, closesAt: 1320 }]
    const original = await readDay(1)
    const draft = { dayOfWeek: 1, revision: original.revision, isClosed: false, intervals: intervals.toReversed() }

    expect(original).toMatchObject({ isClosed: true, intervals: [] })
    expect((await post(`${path}/hours`, draft)).status).toBe(401)
    expect((await post(`${path}/hours`, draft, outsider)).status).toBe(403)
    expect((await get(path, outsider)).status).toBe(403)
    expect(await write(draft)).toMatchObject({ status: 200, body: { data: { day: { intervals } } } })
    const monday = await readDay(1)
    expect(monday.intervals).toEqual(intervals)
    expect(await write(draft)).toMatchObject({ status: 200, body: { data: { day: monday } } })
    expect(await write({ ...draft, intervals: [intervals[0]] })).toMatchObject({ status: 409, body: { day: monday, code: 'conflict' } })
    expect(await write({ dayOfWeek: 1, opensAt: 600, closesAt: 840, isClosed: false })).toMatchObject({ status: 409 })
    expect((await get('/businesses/a-shop')).body.data.hours.filter((hour: { dayOfWeek: number }) => hour.dayOfWeek === 1))
      .toEqual(intervals.map(shift => ({ ...shift, isClosed: false, dayOfWeek: 1 })))

    const change = (intervals: unknown, day = monday) => write({ dayOfWeek: day.dayOfWeek, revision: day.revision, isClosed: false, intervals })
    expect(await change([{ opensAt: 660, closesAt: 840 }, { opensAt: 780, closesAt: 900 }])).toMatchObject({ status: 422, body: { code: 'overlap' } })
    expect(await change([{ opensAt: 119, closesAt: 180 }])).toMatchObject({ status: 422, body: { code: 'overlap' } })
    expect(await change([{ opensAt: 1320, closesAt: 120 }])).toMatchObject({ status: 422, body: { code: 'overlap' } })
    const saturday = await readDay(6)
    expect(await change([{ opensAt: 1380, closesAt: 120 }], saturday)).toMatchObject({ status: 200 })
    const sunday = await readDay(0)
    expect(await change([{ opensAt: 119, closesAt: 180 }], sunday)).toMatchObject({ status: 422, body: { code: 'overlap' } })
    expect(await change([{ opensAt: 119.5, closesAt: 180 }])).toMatchObject({ status: 422, body: { code: 'invalid' } })
    expect(await change([{ opensAt: 780, closesAt: 780 }])).toMatchObject({ status: 422, body: { code: 'invalid' } })
    expect(await change([])).toMatchObject({ status: 422, body: { code: 'invalid' } })
    expect(await readDay(1)).toEqual(monday)
    expect(sunday.intervals).toEqual([{ opensAt: 1320, closesAt: 1560 }])
    expect((await readDay(2)).intervals).toEqual([{ opensAt: 0, closesAt: 1440 }])
    const { body: { data: listing } } = await get('/businesses/a-shop')
    expect(placeViewModel(listing).week).toContainEqual({ name: 'Monday', text: '11:00 to 14:00, 17:00 to 22:00' })
    expect(placeViewModel(listing).week).toContainEqual({ name: 'Tuesday', text: 'Open 24 hours' })
    expect(placeViewModel(listing).week).toContainEqual({ name: 'Sunday', text: '22:00 to 02:00 next day' })

    const changed = [{ opensAt: 120, closesAt: 840 }, { opensAt: 840, closesAt: 1200 }]
    expect(await change(changed)).toMatchObject({ status: 200, body: { data: { day: { intervals: changed } } } })
    expect(await change([changed[1]], await readDay(1))).toMatchObject({ status: 200, body: { data: { day: { intervals: [changed[1]] } } } })
    expect(await write({ dayOfWeek: 1, revision: (await readDay(1)).revision, isClosed: true, intervals: [] }))
      .toMatchObject({ status: 200, body: { data: { day: { isClosed: true, intervals: [] } } } })
    const rows = database.connection().query('SELECT day_of_week, opens_at, closes_at, is_closed FROM business_hours WHERE business_id = ? AND day_of_week = 1').all(businessId)
    // Closed, and still knowing the hours it goes back to.
    expect(rows).toEqual([{ day_of_week: 1, opens_at: 840, closes_at: 1200, is_closed: 1 }])
    assertDatabaseHas('business_hours', { id: night, opens_at: 1320, closes_at: 120 })
    assertDatabaseHas('business_hours', { id: allDay, opens_at: 0, closes_at: 1440 })
  })

  test('only the merchant team can fetch a reusable public review QR', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    seedShop({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const unrelated = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const path = '/manage/a-shop/review-code'
    expect((await get(path, unrelated)).status).toBe(403)
    const response = await route.handleRequest(new Request(`http://localhost${path}`, { headers: merchant }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const { data } = await response.json()
    const review = new URL(data.url)
    expect(data.name).toBe('A Shop')
    expect(data.svg).toStartWith('<svg')
    expect(review.pathname + review.search + review.hash).toBe('/places/a-shop#reviews')
    expect((await get('/businesses/a-shop/reviews')).body.data.canReview).toBe(true)
  })

  test('a merchant can publish, edit and archive a new dish without rewriting earlier orders', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const [otherBusiness] = database.seed('businesses', [factory.business({ slug: 'other-shop', is_partner: 1 })])
    const [foreignSection] = database.seed('categories', [{ name: 'Other shop section', slug: 'other-section', display_order: 1, business_id: otherBusiness }])
    const editor = '/manage/a-shop/item-editor'
    const items = '/manage/a-shop/items'
    const requestId = crypto.randomUUID()
    const draft = { name: 'Charred red pepper', description: 'Slow-roasted peppers', priceCents: 850, prepMinutes: 12, categoryId: null, newSection: 'Small plates', requestId }
    expect((await get(editor)).status).toBe(401)
    expect((await post(items, draft, stranger)).status).toBe(403)
    expect(await post(items, { ...draft, newSection: '', categoryId: foreignSection }, merchant))
      .toMatchObject({ status: 422, body: { code: 'section', message: expect.stringContaining('section') } })
    expect((await post(items, { ...draft, priceCents: 0.1 }, merchant)).status).toBe(422)

    const attempts = await Promise.all([post(items, draft, merchant), post(items, draft, merchant)])
    expect(attempts.map(reply => reply.status)).toEqual([201, 201])
    const { id } = attempts[0]!.body.data
    expect(attempts[1]!.body.data).toEqual({ id })
    assertDatabaseCount('products', 1)
    const { data: saved } = (await get(`${editor}?item=${id}`, merchant)).body
    const section = saved.sections[0]
    expect(saved.item).toMatchObject({ id, name: draft.name, isAvailable: false, archived: false, categoryId: section.id })
    assertDatabaseHas('categories', { id: section.id, business_id: businessId, name: 'Small plates' })

    const buyer = { 'x-visitor': 'testmenuitemguest2026' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId: id, quantity: 1 }] }
    const menu = async () => (await get('/businesses/a-shop/menu')).body.data
    const placeMenu = async () => (await get('/businesses/a-shop')).body.data.menu
    expect((await menu()).sections).toEqual([])
    expect(await placeMenu()).toEqual([])
    expect((await post('/orders/quote', order, buyer)).status).toBe(422)
    expect((await post(`${items}/${id}`, { isAvailable: true }, merchant)).status).toBe(200)
    expect((await menu()).sections).toMatchObject([{ name: 'Small plates', items: [{ id, name: draft.name, priceCents: 850, prepMinutes: 12 }] }])
    expect(await placeMenu()).toMatchObject([{ section: 'Small plates', items: [{ id, name: draft.name }] }])
    expect((await post('/orders/quote', order, buyer)).status).toBe(200)
    const placed = await post('/orders', order, buyer)
    expect(placed.status).toBe(201)
    const orderId = placed.body.data.orderId
    assertDatabaseHas('order_items', { order_id: orderId, product_name: draft.name, price: 850 })
    const legacy = await post('/orders', order, buyer)
    expect(legacy.status).toBe(201)
    database.connection().query('UPDATE order_items SET product_name = NULL WHERE order_id = ?').run(legacy.body.data.orderId)

    expect((await post(`${items}/${id}/details`, { ...draft, name: 'Roasted peppers', priceCents: 925, newSection: '', categoryId: section.id }, merchant)).status).toBe(200)
    expect((await menu()).sections[0].items[0]).toMatchObject({ id, name: 'Roasted peppers', priceCents: 925 })
    const archive = `${items}/${id}/archive`
    expect((await post(archive, { archived: true }, stranger)).status).toBe(403)
    expect((await post(archive, { archived: true }, merchant)).status).toBe(200)
    expect((await post(`${items}/${id}`, { isAvailable: true }, merchant)).status).toBe(422)
    expect((await post(`${items}/${id}/details`, draft, merchant)).status).toBe(409)
    expect((await get(`${items}/${id}/options`, merchant)).status).toBe(404)
    expect((await menu()).sections).toEqual([])
    expect(await placeMenu()).toEqual([])
    expect((await post('/orders', order, buyer)).status).toBe(422)
    assertDatabaseHas('order_items', { order_id: legacy.body.data.orderId, product_name: draft.name, price: 850 })
    expect((await get('/orders/mine', buyer)).body.data.map((entry: { items: string[] }) => entry.items)).toEqual([[`1 × ${draft.name}`], [`1 × ${draft.name}`]])
    expect((await post(archive, { archived: false }, merchant)).status).toBe(200)
    expect((await get(`${editor}?item=${id}`, merchant)).body.data.item).toMatchObject({ archived: false, isAvailable: false })
    expect((await post('/orders/quote', order, buyer)).status).toBe(422)
  })

  test('paid extras per dish survive checkout, the kitchen board and the thermal ticket', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { productId } = shopWithADish({ team_id: teamId }, { name: 'Pizza', price: 1000 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const [groupId] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 3, allows_quantity: 1, product_id: productId }])
    const [olives, peppers] = database.seed('modifiers', [
      { name: 'Olives', price_delta_cents: 150, is_available: 1, modifier_group_id: groupId },
      { name: 'Peppers', price_delta_cents: 75, is_available: 1, modifier_group_id: groupId },
    ])
    const buyer = { 'x-visitor': 'receiptbuyerwithoptions123' }
    const placed = await post('/orders', {
      businessSlug: 'a-shop', fulfilment: 'pickup',
      lines: [{ productId, quantity: 3, modifierIds: [olives, olives, peppers], notes: 'Well done' }],
    }, buyer)
    expect(placed.status).toBe(201)
    const { orderId, pricing } = placed.body.data
    expect(pricing.subtotalCents).toBe(4125)
    database.connection().query('UPDATE modifiers SET name = ? WHERE id = ?').run('Black olives', olives!)

    const path = `/orders/track/${placed.body.data.trackingToken}`
    const receipt = (await get(path, buyer)).body.data.items
    const line = { rowKey: expect.any(String), name: 'Pizza', quantity: 3 }
    expect(receipt).toEqual([{ ...line, modifiers: ['2× Olives', 'Peppers'] }])
    expect((await get(path)).body.data.items).toEqual([line])
    expect((await get(path, { 'x-visitor': 'unrelatedreceiptviewer123' })).body.data.items).toEqual([line])
    expect((await get(path, buyer)).body.data.items).toEqual(receipt)

    const board = await get('/merchant/a-shop/board', merchant)
    const ticket = await get(`/merchant/a-shop/orders/${orderId}/ticket`, merchant)
    expect(board.status).toBe(200)
    expect(ticket.status).toBe(200)
    const item = { quantity: 3, name: 'Pizza', notes: 'Well done' }
    expect(board.body.data.active).toMatchObject([{ id: orderId, items: [{ ...item, modifiers: ['Extras: 2× Olives', 'Extras: Peppers'] }] }])
    expect(ticket.body.data.items).toEqual([{ ...item, modifiers: ['2x Olives', 'Peppers'] }])
    const printed = Buffer.from(ticket.body.data.escPosBase64, 'base64').toString('ascii')
    expect(printed).toContain('3x Pizza')
    expect(printed).toContain('   + 2x Olives\n   + Peppers\n   NOTE: Well done')
  })

  test('merchants set repeat quantities and the public menu and quote enforce the same limits', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { productId } = shopWithADish({ team_id: teamId }, { price: 1000 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const path = `/manage/a-shop/items/${productId}/options`
    const save = (revision: string, group: object) => post(path, { revision, groups: [group] }, merchant)
    const menuGroup = async () => (await get('/businesses/a-shop/menu')).body.data.sections.flatMap((section: any) => section.items)[0].groups[0]
    const { revision } = (await get(path, merchant)).body.data
    const option = { name: 'Olives', delta: 150, available: true, selected: false }
    const draft = { name: 'Toppings', description: '', min: 2, max: 3, allowsQuantity: true, options: [option] }
    expect((await save(revision, { ...draft, allowsQuantity: 'false' })).body.code).toBe('invalid')
    expect((await save(revision, { ...draft, allowsQuantity: false })).body.code).toBe('choices')
    expect((await save(revision, { ...draft, options: [{ ...option, delta: -350 }] })).body.code).toBe('price')
    const created = (await save(revision, draft)).body.data
    const [group] = created.groups
    expect(group.allowsQuantity).toBe(true)
    expect(await menuGroup()).toMatchObject({ allowsQuantity: true, min: 2, max: 3 })
    const quote = (count: number) => post('/orders/quote', {
      businessSlug: 'a-shop', fulfilment: 'pickup',
      lines: [{ productId, quantity: 2, modifierIds: Array(count).fill(group.options[0].id) }],
    })
    expect((await quote(1)).status).toBe(422)
    expect((await quote(2)).body.data.subtotalCents).toBe(2600)
    expect((await quote(4)).status).toBe(422)

    const legacy = (await save(created.revision, { ...group, allowsQuantity: undefined, min: 1 })).body.data
    expect(legacy.groups[0].allowsQuantity).toBe(true)
    expect((await save(legacy.revision, { ...legacy.groups[0], allowsQuantity: false })).status).toBe(200)
    expect((await menuGroup()).allowsQuantity).toBe(false)
    expect((await quote(2)).status).toBe(422)
  })

  test('merchant options reach the menu and checkout while archived choices retain their order history', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { productId } = shopWithADish({ team_id: teamId }, { price: 1000 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const other = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const path = `/manage/a-shop/items/${productId}/options`

    expect((await get(path)).status).toBe(401)
    expect((await get(path, other)).status).toBe(403)
    expect((await post(path, {}, other)).status).toBe(403)
    expect((await get('/manage/a-shop/items/99999/options', merchant)).status).toBe(404)
    const { data: original } = (await get(path, merchant)).body
    expect(original.groups).toEqual([])
    const draft = {
      name: 'Extra toppings', description: '', min: 0, max: 1, options: [
        { name: 'Olives', delta: 150, available: true, selected: false },
        { name: 'Peppers', delta: 75, available: true, selected: false },
      ],
    }
    expect((await post(path, {
      revision: original.revision, groups: [{ ...draft, options: [{ ...draft.options[0], delta: -1000 }] }],
    }, merchant)).body.code).toBe('price')
    const save = await post(path, { revision: original.revision, groups: [draft] }, merchant)
    expect(save.status).toBe(200)
    const { data: created } = save.body
    const [group] = created.groups
    const [olives, peppers] = group.options
    expect((await post(path, { revision: original.revision, groups: [] }, merchant)).status).toBe(409)

    const menu = (await get('/businesses/a-shop/menu')).body.data
    expect(menu.sections.flatMap((section: any) => section.items)[0].groups).toMatchObject([
      { id: group.id, options: [
        { id: olives.id, name: 'Olives', priceDeltaCents: 150 },
        { id: peppers.id, name: 'Peppers', priceDeltaCents: 75 },
      ] },
    ])
    const order = (modifierIds: number[]) => ({ businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1, modifierIds }] })
    expect((await post('/orders/quote', order([olives.id, peppers.id]))).status).toBe(422)
    expect((await post('/orders/quote', order([olives.id, olives.id]))).status).toBe(422)
    expect((await post('/orders', order([olives.id]))).status).toBe(201)
    assertDatabaseHas('order_item_modifiers', { modifier_id: olives.id, name: 'Olives', price_delta_cents: 150 })

    const newName = { ...group, options: [{ ...peppers, name: 'Sweet peppers', selected: true }] }
    const updates = await Promise.all([
      post(path, { revision: created.revision, groups: [newName] }, merchant),
      post(path, { revision: created.revision, groups: [newName] }, merchant),
    ])
    expect(updates.map(result => result.status).sort()).toEqual([200, 409])
    expect((await post('/orders/quote', order([olives.id]))).status).toBe(422)
    assertDatabaseHas('order_item_modifiers', { modifier_id: olives.id, name: 'Olives', price_delta_cents: 150 })
    const result = updates.find(update => update.status === 200)!.body.data
    expect(result.groups[0].options).toEqual([{ ...peppers, name: 'Sweet peppers', selected: true }])
    expect((await post(path, { revision: result.revision, groups: [] }, merchant)).status).toBe(200)
    const { data: cleared } = (await get(path, merchant)).body
    expect(cleared.groups).toEqual([])
    expect((await post('/orders/quote', order([peppers.id]))).status).toBe(422)

    expect((await post(path, {
      revision: cleared.revision, groups: [{ ...draft, options: [{ ...draft.options[0], delta: -900 }] }],
    }, merchant)).status).toBe(200)
    const quickEdit = `/manage/a-shop/items/${productId}`
    expect((await post(quickEdit, { priceCents: 900 }, merchant)).status).toBe(422)
    expect((await post(quickEdit, { priceCents: 900.6 }, merchant)).status).toBe(422)
    const edited = await post(quickEdit, { priceCents: 901 }, merchant)
    expect(edited.status).toBe(200)
    expect(edited.body.data).toMatchObject({ ok: true, item: { id: productId, priceCents: 901, isAvailable: true } })
  })

  test('merchant quick price edits keep the newer price when two requests use the same original price', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { productId } = shopWithADish({ team_id: teamId }, { price: 1000, is_available: 1 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const path = `/manage/a-shop/items/${productId}`

    const edits = await Promise.all([
      post(path, { priceCents: 1150, expectedPriceCents: 1000 }, merchant),
      post(path, { priceCents: 1250, expectedPriceCents: 1000 }, merchant),
    ])
    expect(edits.map(edit => edit.status).sort()).toEqual([200, 409])
    const savedPrice: number = edits.find(edit => edit.status === 200)!.body.data.item.priceCents
    const reviewedPrice = savedPrice === 1150 ? 1250 : 1150
    expect(edits.find(edit => edit.status === 409)!.body).toMatchObject({
      code: 'menu_price_conflict',
      data: { item: { id: productId, priceCents: savedPrice } },
    })
    expect((await get('/businesses/a-shop/menu')).body.data.sections[0].items[0].priceCents).toBe(savedPrice)

    expect((await post(path, { isAvailable: false }, merchant)).status).toBe(200)
    const replay = await post(path, { priceCents: savedPrice, expectedPriceCents: 1000 }, merchant)
    expect(replay.status).toBe(200)
    expect(replay.body.data.item.isAvailable).toBe(false)
    const reviewed = await post(path, { priceCents: reviewedPrice, expectedPriceCents: savedPrice }, merchant)
    expect(reviewed.status).toBe(200)
    expect(reviewed.body.data.item).toMatchObject({ id: productId, priceCents: reviewedPrice, isAvailable: false })
    expect((await post(path, { priceCents: 2000, expectedPriceCents: '0' }, merchant)).status).toBe(422)
  })

  test('a merchant added to another business as staff works its board but cannot refund, discount or reprice there', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId, productId } = shopWithADish({ team_id: teamId, offers_dine_in: 1 }, { price: 1000, is_available: 1 })
    const [ownTeamId] = database.seed('teams', [{ name: 'Own Shop', uuid: crypto.randomUUID() }])
    database.seed('businesses', [factory.business({ slug: 'own-shop', team_id: ownTeamId, is_partner: 1 })])
    const staff = { authorization: `Bearer ${await signIn(['merchant'], 'staff-elsewhere@example.invalid')}` }
    const staffId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get('staff-elsewhere@example.invalid')!.id
    database.seed('team_members', [
      { team_id: ownTeamId, user_id: staffId, role: 'owner', status: 'active' },
      { team_id: teamId, user_id: staffId, role: 'member', status: 'active' },
    ])
    const [tableId] = database.seed('tables', [{ business_id: businessId, label: 'Patio', seats: 2, qr_token: crypto.randomUUID() }])
    const [tabId] = database.seed('tabs', [{
      business_id: businessId, table_id: tableId, uuid: crypto.randomUUID(), status: 'closed', total_cents: 900, paid_cents: 900, split_mode: 'even',
    }])
    const [shareId] = database.seed('dine_tab_shares', [{
      uuid: crypto.randomUUID(), tab_id: tabId, currency: 'usd', amount_cents: 900, share_number: 1,
      paid_at: 1700000000, stripe_checkout_id: 'cs_test_staff', stripe_payment_id: 'pi_staff',
    }])

    expect((await get('/merchant/a-shop/board', staff)).status).toBe(200)
    expect((await post(`/manage/a-shop/dine-payments/${shareId}/refund`, { amountCents: 900 }, staff)).status).toBe(403)
    expect((await post('/manage/a-shop/promos', { code: 'STAFF100', discountType: 'percentage', discountValue: 100 }, staff)).status).toBe(403)
    expect((await post(`/manage/a-shop/items/${productId}`, { priceCents: 1 }, staff)).status).toBe(403)
    assertDatabaseCount('dine_share_refunds', 0)
    assertDatabaseCount('coupons', 0)
    expect((await get('/businesses/a-shop/menu')).body.data.sections[0].items[0].priceCents).toBe(1000)

    // Their own business is still theirs to run.
    expect((await get('/manage/own-shop/promos', staff)).status).toBe(200)
  })

  test('merchant tables keep historical tabs and cannot retire or replace a code while a bill is open', async () => {
    const [team] = database.seed('teams', [{ name: 'Shop Team', uuid: crypto.randomUUID() }])
    seedShop({ team_id: team, offers_dine_in: 1 })
    const ownerEmail = 'table-owner@example.invalid'
    const owner = { authorization: `Bearer ${await signIn(['merchant'], ownerEmail)}` }
    const other = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(ownerEmail)!
    database.seed('team_members', [{ team_id: team, user_id: user.id, role: 'owner', status: 'active' }])
    const path = '/manage/a-shop/tables'
    const codesPath = '/manage/a-shop/codes'
    const values = { label: ' Patio  1 ', seats: 4 }
    expect((await get(path)).status).toBe(401)
    expect((await get(path, other)).status).toBe(403)
    expect((await post(path, values, other)).status).toBe(403)
    expect((await post(path, { ...values, seats: 41 }, owner)).status).toBe(422)
    const created = await post(path, values, owner)
    expect(created.status).toBe(201)
    expect((await post(path, { label: 'patio 1', seats: 2 }, owner)).status).toBe(409)
    const id = created.body.data.id
    const tablePath = `${path}/${id}`

    async function row() {
      return (await get(path, owner)).body.data.tables[0]
    }
    async function code() {
      const codes = (await get(codesPath, owner)).body.data
      return new URL(codes[0].url).pathname.split('/').at(-1)
    }
    const first = await row()
    expect(first).toMatchObject({ id, label: 'Patio 1', seats: 4, active: true, hasOpenBill: false })
    expect(first.qrToken).toBeUndefined()
    expect(first.qr_token).toBeUndefined()
    const updated = await post(tablePath, { action: 'save', label: 'Patio 2', seats: 6, revision: first.revision }, owner)
    expect(updated.status).toBe(200)
    expect((await post(tablePath, { action: 'rotate', revision: first.revision }, owner)).body.code).toBe('conflict')

    const oldCode = await code()
    const opened = await get(`/table-sessions/${oldCode}`)
    expect(opened.status).toBe(200)
    expect(opened.body.data.table).toMatchObject({ label: 'Patio 2', seats: 6 })
    for (const action of ['retire', 'rotate']) {
      const blocked = await post(tablePath, { action, revision: (await row()).revision }, owner)
      expect(blocked).toMatchObject({ status: 409, body: { code: 'open_bill' } })
    }
    database.connection().query("UPDATE tabs SET status = 'awaiting_payment' WHERE id = ?").run(opened.body.data.tab.id)
    expect((await post(tablePath, { action: 'rotate', revision: (await row()).revision }, owner)).body.code).toBe('open_bill')
    database.connection().query("UPDATE tabs SET status = 'closed' WHERE id = ?").run(opened.body.data.tab.id)
    expect((await post(tablePath, { action: 'rotate', revision: (await row()).revision }, owner)).status).toBe(200)
    const newCode = await code()
    expect(newCode).not.toBe(oldCode)
    expect((await get(`/table-sessions/${oldCode}`)).status).toBe(404)
    expect((await post(tablePath, { action: 'retire', revision: (await row()).revision }, owner)).status).toBe(200)
    expect((await get(codesPath, owner)).body.data).toEqual([])
    expect((await get(`/table-sessions/${newCode}`)).status).toBe(404)
    assertDatabaseHas('tabs', { id: opened.body.data.tab.id, table_id: id, status: 'closed' })
    expect((await post(tablePath, { action: 'restore', revision: (await row()).revision }, owner)).status).toBe(200)
    expect((await get(`/table-sessions/${newCode}`)).status).toBe(200)
  })

  test('the merchant sees collected shares and live tab balances and can close only a truly empty scan', async () => {
    const [team] = database.seed('teams', [{ name: 'Shop Team', uuid: crypto.randomUUID() }])
    const { businessId, marketId } = seedShop({ team_id: team, offers_dine_in: 1 })
    database.connection().query("UPDATE markets SET currency = 'eur' WHERE id = ?").run(marketId)
    const ownerEmail = 'dine-tabs-owner@example.invalid'
    const owner = { authorization: `Bearer ${await signIn(['merchant'], ownerEmail)}` }
    const other = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(ownerEmail)!
    database.seed('team_members', [{ team_id: team, user_id: user.id, role: 'owner' }])
    const emptyCode = crypto.randomUUID()
    const [emptyTableId, orderTableId, payTableId, closedTableId] = database.seed('tables', [
      { business_id: businessId, label: 'Window', qr_token: emptyCode, seats: 2 },
      { business_id: businessId, label: 'Garden', qr_token: crypto.randomUUID(), seats: 4 },
      { business_id: businessId, label: 'Patio', qr_token: crypto.randomUUID(), seats: 4 },
      { business_id: businessId, label: 'Bar', qr_token: crypto.randomUUID(), seats: 2 },
    ])
    const [empty, ordering, paying, closed] = database.seed('tabs', [
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: emptyTableId, status: 'open', total_cents: 0, paid_cents: 0 },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: orderTableId, status: 'open', total_cents: 0, paid_cents: 0 },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: payTableId, status: 'awaiting_payment', total_cents: 1901, paid_cents: 951 },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: closedTableId, status: 'closed', total_cents: 2000, paid_cents: 2000 },
    ])
    database.seed('orders', [
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: orderTableId, tab_id: ordering, order_type: 'DINE_IN', status: 'DELIVERED', total_amount: 1490, currency: 'eur' },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: orderTableId, tab_id: ordering, order_type: 'DINE_IN', status: 'CANCELLED', total_amount: 300, currency: 'usd' },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: payTableId, tab_id: paying, order_type: 'DINE_IN', status: 'DELIVERED', total_amount: 1901, currency: 'eur' },
    ])
    database.seed('dine_tab_shares', [
      { uuid: crypto.randomUUID(), tab_id: paying, currency: 'eur', amount_cents: 951, share_number: 1, paid_at: 1700000000 },
      { uuid: crypto.randomUUID(), tab_id: paying, currency: 'eur', amount_cents: 950, share_number: 2 },
      { uuid: crypto.randomUUID(), tab_id: closed, currency: 'eur', amount_cents: 2000, share_number: 1, paid_at: 1700000000, stripe_checkout_id: 'cs_test_closed_tab', stripe_payment_id: 'pi_test_closed_tab' },
    ])
    const path = '/manage/a-shop/dine-tabs'
    expect((await get(path)).status).toBe(401)
    expect((await get(path, other)).status).toBe(403)
    expect((await post(`${path}/${empty}/close`, {}, other)).status).toBe(403)
    const { data } = (await get(path, owner)).body
    expect(data).toMatchObject([
      { id: paying, tableName: 'Patio', status: 'awaiting_payment', rounds: 1, totalCents: 1901, paidCents: 951, remainingCents: 950, currency: 'eur', canCloseEmpty: false, hasPayments: false, outsideCents: 0, unpaidShares: [{ number: 2, amountCents: 950 }] },
      { id: ordering, tableName: 'Garden', status: 'open', rounds: 1, totalCents: 1490, remainingCents: 1490, currency: 'eur', canCloseEmpty: false },
      { id: empty, tableName: 'Window', status: 'open', rounds: 0, remainingCents: 0, currency: 'eur', canCloseEmpty: true },
      { id: closed, tableName: 'Bar', status: 'closed', paidCents: 2000, remainingCents: 0, currency: 'eur', canCloseEmpty: false, hasPayments: true },
    ])
    expect(JSON.stringify(data)).not.toContain(emptyCode)
    // The unpaid share was paid in cash: only this restaurant's staff can say so, once.
    const share = `${path}/${paying}/shares/2/close`
    expect((await post(share, { how: 'paid_directly' })).status).toBe(401)
    expect((await post(share, { how: 'paid_directly' }, other)).status).toBe(403)
    expect((await post(share, { how: 'free' }, owner)).status).toBe(422)
    expect((await post(`${path}/${paying}/shares/1/close`, { how: 'written_off' }, owner)).status).toBe(409)
    for (const id of [ordering, paying, closed])
      expect((await post(`${path}/${id}/close`, {}, owner)).status).toBe(409)
    expect((await post(`${path}/${empty}/close`, {}, owner)).status).toBe(200)
    assertDatabaseHas('tabs', { id: empty, table_id: emptyTableId, status: 'abandoned' })
    expect((await post(`${path}/${empty}/close`, {}, owner)).status).toBe(409)
    const next = await get(`/table-sessions/${emptyCode}`)
    expect(next.body.data.tab.id).not.toBe(empty)
    expect(next.body.data.tab.status).toBe('open')
    expect((await get(path, owner)).body.data.map((tab: { id: number }) => tab.id)).not.toContain(empty)

    // Everything on the bill was cancelled: nothing is owed, so it can be closed.
    database.connection().query(`UPDATE orders SET status = 'CANCELLED' WHERE tab_id = ?`).run(ordering!)
    expect((await get(path, owner)).body.data.find((tab: { id: number }) => tab.id === ordering)).toMatchObject({ canCloseEmpty: true })
    expect((await post(`${path}/${ordering}/close`, {}, owner)).status).toBe(200)
  })
})
