import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { factory, refreshDatabase } from '../support/database'
import { businessBySlug, searchBusinesses } from '../../app/Actions/Business/search'
import { tallyFacets } from '../../app/Actions/Business/discovery-facets'
import { resolvePromo } from '../../app/Actions/Order/promo'
import { orderTimesFor } from '../../app/Actions/Order/order-times'
import { globalTypeahead } from '../../app/Actions/Social/typeahead'
import { dayChip, timeWindowLabel } from '../../app/Shared/order-time'
import { reservationSlotsForDay } from '../../app/Shared/reservation-days'
import { matchesTaste, discoverySearchWords, matchesDiscoveryWords } from '../../app/Shared/discovery-search'
import { parseDiscoveryBounds } from '../../app/Shared/discovery-filters'
import { validateReservationRequest, summarizeMerchantCarts, filterUpcomingReservations } from '../../app/Shared/commerce-extensions'
import { placementFingerprint } from '../../app/Actions/Order/placement-attempt'
import { cartHandlers, newFlow } from '../../resources/functions/cart'
import { readAllActiveCarts } from '../../resources/functions/cart-badge'
import { shrinkPhoto } from '../../resources/lib/order-photos'
import { buyerReservations, createTableReservation, reservationSlotsFor } from '../../app/Actions/Dine/reservations'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { menuFor } from '../../app/Actions/Order/menu'
import { verifySurplusPickup } from '../../app/Actions/Business/surplus'
import { publicWaitlistStatus, setWaitlistEnabled, waitEstimateMinutes } from '../../app/Actions/Dine/waitlist'
import { ordersForBuyer } from '../../app/Actions/Order/api'
import { recentReorderShortcuts } from '../../app/Actions/Order/reorder'

const db = refreshDatabase()
const point = { latitude: 34.0195, longitude: -118.4912 }
const partner = (overrides = {}) => factory.business({ slug: 'cafe', is_partner: 1, offers_pickup: 1, offers_delivery: 1, ...overrides })
const la = 'America/Los_Angeles'
const times = (opensAt: number, closesAt: number, day = '2026-12-03') =>
  reservationSlotsForDay([{ dayOfWeek: 4, opensAt, closesAt }], day, { partySize: 2, seatsFreeAt: () => 4 }).map(s => s.time)

test('pickup ETA agrees across both parameters', async () => {
  db.seed('businesses', [partner()])
  const eta = async (q: object) => (await searchBusinesses({ ...point, ...q }))[0]?.estimatedEtaMinutes
  const selected = await eta({ service: 'pickup' })
  expect(selected).toBeGreaterThan(0)
  expect(selected).toBe(await eta({ fulfilment: 'pickup' }))
})
test('unknown delivery cost does not qualify as free', async () => {
  db.seed('businesses', [partner()])
  expect((await searchBusinesses({ maxDeliveryFeeCents: 0 })).map(b => b.slug)).toEqual([])
})
test('rating matches documented example', async () => {
  db.seed('businesses', [partner({ rating_average: 5, rating_count: 1 }), partner({ slug: 'established', rating_average: 4.8, rating_count: 45 })])
  expect((await searchBusinesses({ sort: 'rating' }))[0]?.slug).toBe('established')
})
for (const [name, fields] of [
  ['future', { start_date: '2099-01-01' }],
  ['spent', { usage_limit: 1, usage_count: 1 }],
  ['last day', { end_date: '2026-12-04' }],
] as const) {
  test('promo matches checkout on ' + name, async () => {
    freeze()
    const [market_id] = db.seed('markets', [factory.market({ timezone: 'UTC' })])
    const [business_id] = db.seed('businesses', [partner({ market_id })])
    db.seed('coupons', [{ uuid: crypto.randomUUID(), business_id, code: 'TRY10', is_active: 1, discount_type: 'percentage', discount_value: 10, ...fields }])
    const accepted = (await resolvePromo('TRY10', business_id!, 2000, new Date(), 'UTC')).ok
    expect((await searchBusinesses({ hasPromo: true })).length > 0).toBe(accepted)
  })
}
test('kitchen pause excludes slots during the pause', async () => {
  const [business_id] = db.seed('businesses', [partner({ orders_paused_until: '2099-01-01T00:00:00.000Z' })])
  db.seed('business_hours', Array.from({ length: 7 }, (_, day_of_week) => ({ business_id, day_of_week, opens_at: 600, closes_at: 1300, is_closed: 0 })))
  expect((await orderTimesFor('cafe'))?.days.length).toBe(0)
})
test('typeahead and full search agree on accents', async () => {
  db.seed('businesses', [partner({ name: 'Döner' })])
  const matches = await searchBusinesses({ q: 'doner' })
  expect(matches).toHaveLength(1)
  expect((await globalTypeahead('doner')).places).toHaveLength(matches.length)
})
test('one restaurant cannot count as two cuisine hits', () => {
  expect(tallyFacets([{ cuisine: 'Thai, thai' }]).cuisines).toEqual([])
})
test('doener matches Döner', () => expect(matchesDiscoveryWords(discoverySearchWords('doener'), 'doner')).toBe(true))
test('taste matches tag spelling', () => expect(matchesTaste(['gluten_free'], 'gluten-free')).toBe(true))
test('empty coordinates are invalid', () => expect(parseDiscoveryBounds(',,,')).toBeNull())
test('no bookings before opening', () => expect(times(1410, 1500)).toEqual(['23:30']))
test('overnight bookings continue into Friday', () => expect(times(1320, 1560, '2026-12-04')).toContain('00:30'))
test('tomorrow follows local calendar', () => expect(dayChip('2026-03-08T18:00Z', la, new Date('2026-03-08T07:30Z')).relative).toBe('tomorrow'))
test.each([
  [la, '2026-11-02T07:30Z', '2026-11-02T19:00Z'],
  ['Europe/Berlin', '2026-03-28T22:30Z', '2026-03-29T10:00Z'],
  ['Europe/Berlin', '2026-10-24T22:30Z', '2026-10-26T11:00Z'],
])('compares calendar dates through daylight saving changes in %s', (zone, now, slot) => {
  expect(dayChip(slot, zone, new Date(now)).relative).toBe('tomorrow')
})
test('repeated hour windows can be distinguished', () => {
  const label = (hour: string) => timeWindowLabel('2026-11-01T' + hour + ':00Z', '2026-11-01T' + hour + ':30Z', la, 'en-US')
  expect(label('08')).not.toBe(label('09'))
})
const booking = { guestName: 'Sample Guest', date: '2026-12-03', time: '19:00', partySize: 2 }
test('fractional parties rejected', () => expect(validateReservationRequest({ ...booking, partySize: 2.4 }).ok).toBe(false))
test('punctuation alone is not a phone', () => {
  const result = validateReservationRequest({ ...booking, guestPhone: '......' })
  expect(result).toMatchObject({ ok: false, field: 'phone' })
})
test('seated parties are no longer upcoming', () => {
  expect(filterUpcomingReservations([{ status: 'seated', reservedDate: booking.date }], booking.date)).toHaveLength(0)
})
test('malformed saved quantities cannot poison badge counts', () => {
  const [cart] = summarizeMerchantCarts([{ slug: 'cafe', savedAt: Date.now(), lines: [{ productId: 1, quantity: Number('bad'), unitCents: 199 }] }])
  expect(Number.isFinite(cart?.itemCount ?? 0)).toBe(true)
})

test('changing the autonomous delivery option changes the submitted choices', () => {
  const input = { businessSlug: 'cafe', lines: [{ productId: 1, quantity: 1 }], fulfilment: 'delivery' as const }
  expect(placementFingerprint(input) !== placementFingerprint({ ...input, autonomousDelivery: true })).toBe(true)
})
test('skip nonexistent local reservation times', async () => {
  const [market_id] = db.seed('markets', [factory.market()])
  const [business_id] = db.seed('businesses', [partner({ market_id })])
  db.seed('business_hours', [{ business_id, day_of_week: 0, opens_at: 60, closes_at: 300, is_closed: 0 }])
  const slots = await reservationSlotsFor('cafe', { date: '2026-03-08', now: new Date('2026-03-05T13:00Z') })
  expect(slots?.slots.map(slot => slot.time)).toEqual(['01:00', '01:30', '03:00', '03:30', '04:00', '04:30'])
})
test('late tables occupy seats after midnight', async () => {
  const [market_id] = db.seed('markets', [factory.market()])
  const [business_id] = db.seed('businesses', [partner({ market_id })])
  db.seed('business_hours', [{ business_id, day_of_week: 5, opens_at: 0, closes_at: 300, is_closed: 0 }])
  for (let n = 0; n < 6; n++)
    db.seed('table_reservations', [{ uuid: crypto.randomUUID(), business_id, guest_name: 'Demo', confirmation_code: 'CASE-' + n, party_size: 4, reserved_date: '2026-12-03', time_slot: '23:00', status: 'confirmed' }])
  const slots = await reservationSlotsFor('cafe', { date: '2026-12-04', now: new Date('2026-12-03T13:00Z') })
  expect(slots?.slots[0]?.time).toBe('00:30')
})

const originals = new Map<string, PropertyDescriptor | undefined>()
function local(key: string, value: unknown) {
  if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
}
afterEach(() => {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  originals.clear()
})
function signal<T>(value: T) {
  return Object.assign(() => value, { set: (next: T) => { value = next } })
}
function makeCart() {
  const items = new Map<string, string>()
  const key = 'tipami.cart.cafe'
  local('document', { cookie: 'X-CSRF-Token=fixture' })
  local('localStorage', {
    get length() { return items.size },
    key: (i: number) => [...items.keys()][i],
    getItem: (id: string) => items.get(id) ?? null,
    setItem: (id: string, raw: string) => items.set(id, raw),
    removeItem: (id: string) => items.delete(id),
  })
  local('fetch', async () => Response.json({ data: null }))
  const menu = { business: { name: 'Cafe', offersPickup: true, offersDelivery: true, market: 'la' }, sections: [{ name: 'Menu', items: [{ id: 1, name: 'Bread', groups: [], priceCents: 500 }] }] }
  const page = {
    slug: 'cafe', menu: signal(menu), cart: signal<any[]>([]), cartOpen: signal(false), config: signal(null),
    checkout: signal<any>({ fulfilment: 'delivery', addressLine: '', phone: '5550001234', giftTo: 'Recipient', note: '', tipCents: 0 }),
    addresses: signal([]), quote: signal(null), placed: signal(null), cartError: signal(''), flow: signal(newFlow()),
  }
  const cart = cartHandlers(page as unknown as Parameters<typeof cartHandlers>[0])
  const set = (fields: object) => items.set(key, JSON.stringify({ lines: [{ productId: 1, quantity: 1 }], ...fields }))
  return { cart, page, set, items, key }
}
test('erase the gift phone when cleared', () => {
  const { page, cart } = makeCart()
  cart.openSheet('gift')
  cart.setDraft('draftPhone', '')
  cart.saveSheet()
  expect(page.checkout().phone === '').toBe(true)
})
test('moving the destination to another city clears entrance pins', () => {
  const { page, cart } = makeCart()
  page.checkout.set({ ...page.checkout(), address: { id: 1, line: '1 Main', city: 'West' }, pins: { entrance: { latitude: 34, longitude: -118 } } })
  cart.chooseAddress({ id: 2, line: '1 Main', city: 'East', verifiedMarket: 'la' })
  expect(page.checkout().pins.entrance).toBeNull()
})
test('a cleared basket in a second tab no longer appears in the first', () => {
  const { cart, page, items, key } = makeCart()
  cart.addOne(1)
  items.delete(key)
  cart.syncFromStorage()
  expect(page.cart()).toHaveLength(0)
})
test('badge and checkout agree on undated baskets', () => {
  const { set, page, cart } = makeCart()
  set({})
  const visible = readAllActiveCarts().length > 0
  cart.restoreCart()
  expect(visible).toBe(page.cart().length > 0)
})
test('invalid rows do not block pending order recovery', () => {
  const { set, page, cart } = makeCart()
  set({ savedAt: Date.now(), placementKey: crypto.randomUUID(), attemptPending: true, lines: [null] })
  cart.restoreCart()
  expect(page.checkout().attemptPending).toBe(true)
})
test('a missing canvas context falls back to the source photo', async () => {
  const source = new Blob(['source'], { type: 'image/png' })
  local('createImageBitmap', async () => ({ width: 8, height: 8, close() {} }))
  local('document', { createElement: () => ({ getContext: () => null, toBlob: (cb: (b: Blob) => void) => cb(new Blob(['blank'])) }) })
  expect(await (await shrinkPhoto(source)).text()).toBe('source')
})

const buyer = { visitorToken: 'reviewvisitor0000001', userId: null }
const freeze = () => setSystemTime(new Date('2026-12-04T20:00Z'))
afterEach(() => setSystemTime())

test('checkout menu and discovery agree on busy prep', async () => {
  db.seed('businesses', [partner({ busy_prep_bump_minutes: 15 })])
  expect((await menuFor('cafe'))?.business.prepTimeMinutes).toBe((await searchBusinesses())[0]?.prepTimeMinutes)
})
test('checkout menu and detail agree on a kitchen pause', async () => {
  db.seed('businesses', [partner({ orders_paused_until: '2099-01-01T00:00:00Z' })])
  expect((await menuFor('cafe'))?.business.ordersPaused).toBe((await businessBySlug('cafe'))?.ordersPaused)
})
test('out of window menu items are identified in dish search', async () => {
  freeze()
  const [market_id] = db.seed('markets', [factory.market()])
  const [business_id] = db.seed('businesses', [partner({ market_id })])
  const [product_id] = db.seed('products', [factory.product({ business_id, name: 'Brunchcake' })])
  db.seed('menu_availabilities', [{ business_id, product_id, windows: JSON.stringify([{ dayOfWeek: 4, opensAt: 660, closesAt: 720 }]) }])
  expect((await menuFor('cafe'))?.sections[0]?.items[0]?.availableAtMenuTime).toBe(false)
  const hits = await searchBusinesses({ q: 'Brunchcake' })
  expect(hits.flatMap(b => b.matchingDishes)).toMatchObject([{ name: 'Brunchcake', availableAtMenuTime: false }])
})
async function reservations(history: boolean) {
  freeze()
  const [market_id] = db.seed('markets', [factory.market()])
  const [business_id] = db.seed('businesses', [partner({ market_id })])
  const customer_id = await customerForVisitor(buyer.visitorToken)
  const seed = (status: string, reserved_date: string, n: number) => db.seed('table_reservations', Array.from({length: n}, () => ({
    uuid: crypto.randomUUID(), business_id, customer_id, guest_name: 'Example', confirmation_code: crypto.randomUUID().slice(0, 8),
    party_size: 2, time_slot: '19:00', status, reserved_date,
  })))
  if (history) {
    seed('confirmed', '2026-12-05', 1)
    seed('cancelled', '2026-12-06', 40)
  }
  else {
    for (const date of ['03','05','06','07']) seed('confirmed', '2026-12-' + date, 1)
  }
}
test('future cancellations do not bury an active booking', async () => {
  await reservations(true)
  expect((await buyerReservations(buyer)).some(b => b.status === 'confirmed')).toBe(true)
})
test('the same evening slot counts in Los Angeles after dinner has passed in Berlin', async () => {
  freeze()
  const [west, east] = db.seed('markets', [
    factory.market({ timezone: la, slug: 'los-angeles' }),
    factory.market({ timezone: 'Europe/Berlin', slug: 'berlin' }),
  ])
  const [cafe, bistro] = db.seed('businesses', [partner({ market_id: west }), partner({ slug: 'bistro', market_id: east })])
  const customer_id = await customerForVisitor(buyer.visitorToken)
  // Noon in Los Angeles, 21:00 in Berlin. Only three of these five are ahead.
  for (const [business_id, dates] of [[cafe, ['04', '05', '06']], [bistro, ['03', '04']]] as const) {
    db.seed('table_reservations', dates.map(day => ({
      uuid: crypto.randomUUID(), business_id, customer_id, guest_name: 'Guest', confirmation_code: crypto.randomUUID().slice(0, 8),
      party_size: 2, time_slot: '19:00', status: 'confirmed', reserved_date: '2026-12-' + day,
    })))
  }
  const reserve = (day: string) => createTableReservation('cafe', buyer, { ...booking, date: '2026-12-' + day })
  expect(await reserve('07')).toMatchObject({ ok: true })
  expect(await reserve('08')).toMatchObject({ ok: false, code: 'reservation_too_many' })
})
test('yesterday does not consume an upcoming booking allowance', async () => {
  await reservations(false)
  const result = await createTableReservation('cafe', buyer, { ...booking, date: '2026-12-08' })
  expect(result.ok ? 'created' : result.code).toBe('created')
})
async function holds(count: number) {
  freeze()
  const [market_id] = db.seed('markets', [factory.market()])
  const [business_id] = db.seed('businesses', [partner({ market_id })])
  const [surplus_bag_id] = db.seed('surplus_bags', [{
    uuid: crypto.randomUUID(), business_id, title: 'Demo', original_price_cents: 900, rescue_price_cents: 400,
    quantity_total: 600, quantity_remaining: 1, pickup_start: '17:00', pickup_end: '21:00', is_active: 1,
  }])
  const customer_id = await customerForVisitor(buyer.visitorToken)
  db.seed('surplus_reservations', Array.from({length: count}, (_, i) => ({
    uuid: crypto.randomUUID(), customer_id, surplus_bag_id, quantity: 1, total_cents: 400, status: 'reserved',
    pickup_code: 'RES-' + i.toString(16).padStart(6, '0').toUpperCase(),
    created_at: i === count - 1 ? '2026-12-02 18:00:00' : '2026-12-04 18:00:00',
  })))
}
test('sweep sees expired holds past the first 500', async () => {
  await holds(501)
  expect((await runMarketplaceHousekeeping()).expiredSurplusReservations).toBe(1)
})
test('expired holds are rejected even before scheduled cleanup', async () => {
  await holds(1)
  expect((await verifySurplusPickup('cafe', 'RES-000000')).ok).toBe(false)
})

test('wait quotes count parties ahead and allow extra time for larger parties', () => {
  expect(waitEstimateMinutes(0, 2)).toBe(5)
  expect(waitEstimateMinutes(2, 4)).toBe(12)
  expect(waitEstimateMinutes(2, 5)).toBe(16)
  expect(waitEstimateMinutes(20, 5)).toBe(120)
})
test('detail agrees with a disabled waitlist', async () => {
  db.seed('businesses', [partner({ accepts_waitlist: 1, features_json: JSON.stringify({ waitlistEnabled: true }) })])
  await setWaitlistEnabled('cafe', false)
  expect((await businessBySlug('cafe'))?.acceptsWaitlist).toBe((await publicWaitlistStatus('cafe'))?.acceptsWaitlist)
})
async function historyFixture(kind: 'paused' | 'deleted' | 'repeat') {
  const [market_id] = db.seed('markets', [factory.market({ orders_paused: kind === 'paused' ? 1 : 0 })])
  const [first, second] = db.seed('businesses', [partner({ market_id, deleted_at: kind === 'deleted' ? '2026-12-03' : null }), partner({ slug: 'bistro', market_id })])
  const customer_id = await customerForVisitor(buyer.visitorToken)
  const businesses = kind === 'repeat' ? [second, ...Array(12).fill(first)] : [first]
  const ids = db.seed('orders', businesses.map(business_id => ({
    uuid: crypto.randomUUID(), business_id, customer_id, status: 'DELIVERED', order_type: 'PICKUP', total_amount: 500, currency: 'usd',
  })))
  db.seed('order_items', ids.map(order_id => ({ order_id, product_name: 'Bread', quantity: 1, price: 500 })))
}
for (const kind of ['paused', 'deleted'] as const) {
  test('no reorder action for ' + kind + ' destination', async () => {
    await historyFixture(kind)
    expect((await ordersForBuyer(buyer.visitorToken, null))[0]?.canReorder).toBe(false)
  })
}
test('repeat purchases do not bury other reorder shortcuts', async () => {
  await historyFixture('repeat')
  expect((await recentReorderShortcuts(buyer)).map(row => row.businessSlug)).toEqual(['cafe', 'bistro'])
})

