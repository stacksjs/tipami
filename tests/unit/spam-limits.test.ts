import { confirm } from '@stacksjs/newsletter'
import { emailsTo, mailFake } from '@stacksjs/testing'
import { beforeAll, describe, expect, test } from 'bun:test'
import { reserveSurplusBag } from '../../app/Actions/Business/surplus'
import { createTableReservation, MAX_UPCOMING_RESERVATIONS } from '../../app/Actions/Dine/reservations'
import { joinWaitlist, MAX_ACTIVE_WAITLISTS, setWaitlistEnabled } from '../../app/Actions/Dine/waitlist'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import { DELIVERY_LIST_SLUG, subscribe } from '../../app/Actions/Subscriber/subscribe'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

beforeAll(async () => {
  // The framework's email bundle, which the storefront API mounts
  // (STACKS_DEFAULT_ROUTES in config/cloud.ts): it holds the confirm link.
  await import('../../storage/framework/defaults/routes/email')
})

function seedPlaces(count: number, extra: Record<string, unknown> = {}) {
  const [marketId] = database.seed('markets', [factory.market({ currency: 'usd', timezone: 'America/Los_Angeles' })])
  const slugs = Array.from({ length: count }, (_, index) => `place-${index}-${Math.random().toString(36).slice(2, 7)}`)
  const ids = database.seed('businesses', slugs.map(slug => factory.business({
    slug, name: slug, type: 'restaurant', is_partner: 1, offers_dine_in: 1, market_id: marketId, ...extra,
  }))) as number[]
  return slugs.map((slug, index) => ({ slug, id: ids[index]! }))
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt++)
    await Bun.sleep(20)
}

describe('rescue bag holds', () => {
  // 12:00 in Los Angeles on the bags' pickup day, and 21:00 when their window closes.
  const noon = new Date('2026-12-04T20:00:00Z')
  const closed = new Date('2026-12-05T05:00:00Z')

  function seedBags(count: number, publishedOn = '2026-12-04', businessId = seedPlaces(1)[0]!.id) {
    return database.seed('surplus_bags', Array.from({ length: count }, (_, index) => ({
      uuid: crypto.randomUUID(), business_id: businessId, title: `Bag ${index}`, original_price_cents: 1200,
      rescue_price_cents: 450, quantity_total: 3, quantity_remaining: 3, pickup_start: '17:00', pickup_end: '21:00',
      is_active: 1, published_on: publishedOn, created_at: `${publishedOn} 18:00:00`,
    }))) as number[]
  }

  test('one buyer may hold only a few at once, and a passed window frees the slot', async () => {
    const [first, second, third] = seedBags(3)
    const buyer = { visitorToken: 'holdbuyer000000000001', userId: null }

    expect(await reserveSurplusBag(first!, buyer, 1, undefined, noon)).toMatchObject({ ok: true })
    expect(await reserveSurplusBag(second!, buyer, 1, undefined, noon)).toMatchObject({ ok: true })
    expect(await reserveSurplusBag(third!, buyer, 1, undefined, noon)).toMatchObject({ ok: false, status: 409, code: 'too_many_holds' })

    // Somebody else is not held back by this buyer's holds.
    expect(await reserveSurplusBag(third!, { visitorToken: 'holdbuyer000000000002', userId: null }, 1, undefined, noon)).toMatchObject({ ok: true })

    // Replaying a hold already made is not a new hold.
    const attempt = crypto.randomUUID()
    const other = { visitorToken: 'holdbuyer000000000003', userId: null }
    expect(await reserveSurplusBag(first!, other, 1, attempt, noon)).toMatchObject({ ok: true, replayed: false })
    expect(await reserveSurplusBag(second!, other, 1, undefined, noon)).toMatchObject({ ok: true })
    expect(await reserveSurplusBag(first!, other, 1, attempt, noon)).toMatchObject({ ok: true, replayed: true })

    // Once the pickup window is over, those holds keep nothing.
    const [tomorrow] = seedBags(1, '2026-12-05')
    expect(await reserveSurplusBag(tomorrow!, buyer, 1, undefined, new Date('2026-12-05T20:00:00Z'))).toMatchObject({ ok: true })
  })

  test('housekeeping expires holds whose pickup window has passed, and only those', async () => {
    const [bag] = seedBags(1)
    const buyer = { visitorToken: 'holdbuyer000000000009', userId: null }
    expect(await reserveSurplusBag(bag!, buyer, 1, undefined, noon)).toMatchObject({ ok: true })
    const status = () => database.connection().query<{ status: string }, []>('SELECT status FROM surplus_reservations').get()!.status

    expect((await runMarketplaceHousekeeping(noon)).expiredSurplusReservations).toBe(0)
    expect(status()).toBe('reserved')

    expect((await runMarketplaceHousekeeping(closed)).expiredSurplusReservations).toBe(1)
    expect(status()).toBe('expired')
  })
})

describe('waitlist spots', () => {
  test('one spot per place, and only a few places at once', async () => {
    const places = seedPlaces(MAX_ACTIVE_WAITLISTS + 1)
    for (const place of places)
      expect((await setWaitlistEnabled(place.slug, true)).ok).toBe(true)
    const guest = { visitorToken: 'waitlistspam00000001', userId: null }
    const party = { guestName: 'Rae', partySize: 2 }

    expect(await joinWaitlist(places[0]!.slug, guest, party)).toMatchObject({ ok: true })
    expect(await joinWaitlist(places[0]!.slug, guest, party)).toMatchObject({ ok: false, status: 409, code: 'waitlist_already_here' })
    for (const place of places.slice(1, MAX_ACTIVE_WAITLISTS))
      expect(await joinWaitlist(place.slug, guest, party)).toMatchObject({ ok: true })
    expect(await joinWaitlist(places[MAX_ACTIVE_WAITLISTS]!.slug, guest, party)).toMatchObject({ ok: false, status: 409, code: 'waitlist_too_many' })

    // Another party still gets in.
    expect(await joinWaitlist(places[MAX_ACTIVE_WAITLISTS]!.slug, { visitorToken: 'waitlistspam00000002', userId: null }, party)).toMatchObject({ ok: true })
  })
})

describe('table reservations', () => {
  test('one table per place per day, and only a few upcoming bookings at once', async () => {
    const places = seedPlaces(MAX_UPCOMING_RESERVATIONS + 1)
    const guest = { visitorToken: 'bookingspam000000001', userId: null }
    const day = (offset: number) => new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const booking = (date: string) => ({ guestName: 'Rae', partySize: 2, date, time: '18:00' })

    expect(await createTableReservation(places[0]!.slug, guest, booking(day(3)))).toMatchObject({ ok: true })
    expect(await createTableReservation(places[0]!.slug, guest, booking(day(3)))).toMatchObject({ ok: false, status: 409, code: 'reservation_already_that_day' })
    for (const place of places.slice(1, MAX_UPCOMING_RESERVATIONS))
      expect(await createTableReservation(place.slug, guest, booking(day(3)))).toMatchObject({ ok: true })
    expect(await createTableReservation(places[MAX_UPCOMING_RESERVATIONS]!.slug, guest, booking(day(4))))
      .toMatchObject({ ok: false, status: 409, code: 'reservation_too_many' })

    expect(await createTableReservation(places[MAX_UPCOMING_RESERVATIONS]!.slug, { visitorToken: 'bookingspam000000002', userId: null }, booking(day(4))))
      .toMatchObject({ ok: true })
  })
})

describe('the delivery signup', () => {
  test('holds the address until its owner confirms it from the email', async () => {
    mailFake()
    expect(await subscribe('Someone@Example.com', 'home')).toEqual({ ok: true })
    await until(() => emailsTo('someone@example.com').length > 0)

    const membership = () => database.connection().query<{ status: string, double_opt_in: number }, [string]>(`
      SELECT m.status, l.double_opt_in FROM email_list_subscribers m
      JOIN email_lists l ON l.id = m.email_list_id
      JOIN subscribers s ON s.id = m.subscriber_id
      WHERE l.slug = ? AND s.email = 'someone@example.com'
    `).get(DELIVERY_LIST_SLUG)
    expect(membership()).toEqual({ status: 'pending', double_opt_in: 1 })

    const sent = emailsTo('someone@example.com')
    expect(sent).toHaveLength(1)
    const token = decodeURIComponent(/token=([^"&\s]+)/.exec(String(sent[0]!.html ?? sent[0]!.text))![1]!)
    expect((await confirm(token)).ok).toBe(true)
    expect(membership()).toMatchObject({ status: 'subscribed' })
  })

  test('cannot be used to flood an inbox or to learn who signed up', async () => {
    mailFake()
    for (let attempt = 0; attempt < 6; attempt++)
      expect(await subscribe('target@example.com', 'home')).toEqual({ ok: true })
    await Bun.sleep(300)
    expect(emailsTo('target@example.com')).toHaveLength(3)

    expect(await subscribe('not an address', 'home')).toMatchObject({ ok: false })
  })
})
