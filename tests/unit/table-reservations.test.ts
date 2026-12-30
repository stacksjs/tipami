import { beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { resolveRegion } from '../../app/Actions/Business/regions'
import { cancellationDetail } from '../../app/Actions/Dine/merchant-reservations'
import { cancelTableReservation, mostBookedDineOut, reservationSlotsFor } from '../../app/Actions/Dine/reservations'
import { setPushTransportForTests } from '../../app/Actions/Notify/dispatch'
import { addDays, isReservableDate, reservationSlotsForDay, seatsFreeFor } from '../../app/Shared/reservation-days'
import { isCalendarDate } from '../../app/Shared/commerce-extensions'
import { factory } from '../support/database'
import { routeHarness } from '../support/route-harness'

/** Booking a table: which days and times are offered, and what the restaurant sees of it. */

const { database, get, post, seedShop, signIn } = routeHarness()

const visitor = { 'x-visitor': 'reservationvisitor0001' }
/** Friday 4 December 2026, noon in Los Angeles. */
const FRIDAY_NOON = new Date('2026-12-04T20:00:00Z')

beforeEach(() => {
  setSystemTime(FRIDAY_NOON)
  return () => setSystemTime()
})

const at = (hours: number, minutes = 0) => hours * 60 + minutes

/** A dine-in partner in Los Angeles, open Tuesday to Friday for lunch and dinner, closed otherwise. */
function restaurant(overrides: Record<string, unknown> = {}) {
  const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
  const { businessId, marketId } = seedShop({ offers_dine_in: 1, type: 'restaurant', team_id: teamId, ...overrides })
  database.connection().query('UPDATE markets SET timezone = ? WHERE id = ?').run('America/Los_Angeles', marketId)
  database.seed('business_hours', [
    ...[2, 3, 4, 5].flatMap(day => [
      { business_id: businessId, day_of_week: day, opens_at: at(12), closes_at: at(14), is_closed: 0 },
      { business_id: businessId, day_of_week: day, opens_at: at(18), closes_at: at(22), is_closed: 0 },
    ]),
    { business_id: businessId, day_of_week: 6, opens_at: at(12), closes_at: at(22), is_closed: 1 },
  ])
  return { businessId, teamId: teamId! }
}

async function staff(teamId: number, role = 'merchant') {
  const email = `${role}-${teamId}@example.invalid`
  const headers = { authorization: `Bearer ${await signIn([role], email)}` }
  const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!
  database.seed('team_members', [{ team_id: teamId, user_id: user.id, role: 'owner', status: 'active' }])
  return headers
}

const booking = (fields: Record<string, unknown> = {}) => ({ guestName: 'Ana Diner', partySize: 2, date: '2026-12-04', time: '19:00', ...fields })

describe('the calendar', () => {
  test('knows which dates exist, and which are close enough to book', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true)
    for (const date of ['2026-02-31', '2026-02-29', '2026-13-01', '2026-1-1', '', 'tomorrow'])
      expect(isCalendarDate(date), date).toBe(false)
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(isReservableDate('2026-12-03', '2026-12-04')).toBe(false)
    expect(isReservableDate('2026-12-04', '2026-12-04')).toBe(true)
    expect(isReservableDate(addDays('2026-12-04', 60), '2026-12-04')).toBe(true)
    expect(isReservableDate(addDays('2026-12-04', 61), '2026-12-04')).toBe(false)
  })

  test('a place that never said when it opens is offered over the usual hours', () => {
    const slots = reservationSlotsForDay([], '2026-12-04', { partySize: 2, seatsFreeAt: () => 24 })
    expect([slots[0]?.time, slots.at(-1)?.time]).toEqual(['11:30', '21:00'])
  })
})

describe('the times on offer', () => {
  const times = async (options: Parameters<typeof reservationSlotsFor>[1]) => (await reservationSlotsFor('a-shop', options))!.slots.map(slot => slot.time)

  test('cover lunch and dinner, and stop in between', async () => {
    restaurant()
    const slots = await times({ date: '2026-12-08' })
    expect(slots).toEqual(['12:00', '12:30', '13:00', '13:30', '18:00', '18:30', '19:00', '19:30', '20:00', '20:30', '21:00', '21:30'])
  })

  test('are none on a closed day, a past day, a day that does not exist or one too far off', async () => {
    restaurant()
    for (const date of ['2026-12-05', '2026-12-06', '2020-01-01', '2026-02-31', '2099-01-01'])
      expect(await times({ date }), date).toEqual([])
  })

  test('are counted from the restaurant\'s today, not the reader\'s', async () => {
    restaurant()
    // Six in the evening in Los Angeles is already Saturday in UTC and in Berlin.
    setSystemTime(new Date('2026-12-05T02:00:00Z'))
    const { body } = await get('/businesses/a-shop/reservations?day=0')
    expect(body.data).toMatchObject({ today: '2026-12-04', date: '2026-12-04' })
    expect(body.data.slots[0].time).toBe('18:30')
    expect((await get('/businesses/a-shop/reservations?day=4')).body.data.date).toBe('2026-12-08')
  })

  test('are not offered where nobody would read the booking', async () => {
    restaurant({ is_partner: 0 })
    expect((await get('/businesses/a-shop/reservations?day=0')).body.data).toMatchObject({ slots: [], profile: { reservationOffer: { enabled: false } } })
    expect((await post('/businesses/a-shop/reservations', booking(), visitor)).status).toBe(409)
  })
})

describe('how many a restaurant can seat', () => {
  test('is what its tables leave free for the whole sitting', () => {
    const tables = [2, 4, 4]
    expect(seatsFreeFor(tables, [], at(19))).toBe(10)
    // Two people at a table for four take the table, not two of its seats.
    expect(seatsFreeFor(tables, [{ startMinute: at(19), partySize: 2 }, { startMinute: at(19), partySize: 2 }], at(19))).toBe(4)
    // A party that sat down an hour ago, or will in an hour, is still in the way. One 90 minutes off is not.
    for (const start of [at(18), at(20)])
      expect(seatsFreeFor(tables, [{ startMinute: start, partySize: 4 }], at(19))).toBe(6)
    for (const start of [at(17, 30), at(20, 30)])
      expect(seatsFreeFor(tables, [{ startMinute: start, partySize: 4 }], at(19))).toBe(10)
    // Two parties that follow each other share one table.
    expect(seatsFreeFor(tables, [{ startMinute: at(18), partySize: 4 }, { startMinute: at(19, 30), partySize: 4 }], at(19))).toBe(6)
    // A big party has several tables put together.
    expect(seatsFreeFor(tables, [{ startMinute: at(19), partySize: 7 }], at(19))).toBe(2)
    expect(seatsFreeFor([], [], at(19))).toBe(0)
  })

  test('a midnight booking occupies the last sitting the previous night', async () => {
    const { businessId } = restaurant()
    database.seed('business_hours', [{ business_id: businessId, day_of_week: 5, opens_at: at(22), closes_at: at(26), is_closed: 0 }])
    database.seed('tables', [{ business_id: businessId, label: 'One', qr_token: 't'.repeat(32), seats: 4, is_active: 1 }])
    expect((await post('/businesses/a-shop/reservations', booking({ date: '2026-12-05', time: '00:00' }), visitor)).status).toBe(201)
    const friday = await reservationSlotsFor('a-shop', { date: '2026-12-04' })
    expect(friday?.slots.at(-1)?.time).toBe('22:30')
  })

  test('a small room fills up, and frees again after the sitting', async () => {
    const { businessId } = restaurant()
    const [first] = database.seed('tables', [
      { business_id: businessId, label: '1', qr_token: 'a'.repeat(32), seats: 4, is_active: 1 },
      { business_id: businessId, label: '2', qr_token: 'b'.repeat(32), seats: 8, is_active: 0 },
    ])
    const slots = async (partySize = 2) => (await reservationSlotsFor('a-shop', { date: '2026-12-08', partySize }))!.slots.map(slot => slot.time)
    expect(await slots(5)).toEqual([])
    expect((await post('/businesses/a-shop/reservations', booking({ date: '2026-12-08' }), visitor)).status).toBe(201)
    expect(await slots()).toEqual(['12:00', '12:30', '13:00', '13:30', '20:30', '21:00', '21:30'])
    const other = { 'x-visitor': 'v'.repeat(32) }
    expect((await post('/businesses/a-shop/reservations', booking({ date: '2026-12-08', time: '20:00' }), other)).status).toBe(422)
    expect((await post('/businesses/a-shop/reservations', booking({ date: '2026-12-08', time: '20:30' }), other)).status).toBe(201)
    database.connection().query('UPDATE tables SET is_active = 0 WHERE id = ?').run(first!)
    expect(await slots()).toEqual([])
  })

  test('distance ranking filters a cuisine with apostrophes before taking the nearest result', async () => {
    const region = resolveRegion('los-angeles')
    const { latitude, longitude } = region
    const { marketId } = seedShop({ slug: 'closer-pizza', cuisine: 'Pizza', offers_dine_in: 1, latitude, longitude })
    database.seed('businesses', [0.1, 0.01].map((offset, index) => factory.business({
      slug: index === 0 ? 'farther-fish' : 'nearer-fish',
      market_id: marketId,
      is_partner: 1,
      offers_dine_in: 1,
      type: 'restaurant',
      cuisine: "Fish 'n' Chips",
      latitude: latitude + offset,
      longitude,
    })))

    const results = await mostBookedDineOut({ region, cuisine: "fish 'n' chips", sort: 'distance', limit: 1 })
    expect(results.map(place => place.slug)).toEqual(['nearer-fish'])
  })

  test('the busiest restaurants lead, however many are listed before them', async () => {
    const { businessId, marketId } = seedShop({ slug: 'far-down-the-list', offers_dine_in: 1, type: 'restaurant', cuisine: 'Thai', latitude: 34.05, longitude: -118.25 })
    database.seed('businesses', Array.from({ length: 200 }, (_, index) => factory.business({
      slug: `other-${index}`, market_id: marketId, is_partner: 1, type: 'restaurant', cuisine: 'Pizza', latitude: 34.05, longitude: -118.25, rating_average: 5, rating_count: 900,
    })))
    database.connection().query('UPDATE businesses SET id = id + 1000 WHERE id = ?').run(businessId)
    database.seed('table_reservations', [{ uuid: crypto.randomUUID(), business_id: businessId + 1000, guest_name: 'Ana', party_size: 2, reserved_date: '2026-12-04', time_slot: '19:00', status: 'completed', confirmation_code: 'TP-AAAAAA' }])
    const region = resolveRegion('los-angeles')
    expect((await mostBookedDineOut({ region }))[0]).toMatchObject({ slug: 'far-down-the-list', bookingCount: 1 })
    expect((await mostBookedDineOut({ region, cuisine: 'thai', sort: 'rating' })).map(place => place.slug)).toEqual(['far-down-the-list'])
    database.connection().query(`UPDATE businesses SET dining_details_json = '{"acceptsReservations":false}' WHERE slug = 'far-down-the-list'`).run()
    expect(await mostBookedDineOut({ region, cuisine: 'thai' })).toEqual([])
  })
})

describe('booking a table', () => {
  test('promises nothing it does not do', async () => {
    restaurant()
    const { status, body } = await post('/businesses/a-shop/reservations', booking(), visitor)
    expect(status).toBe(201)
    expect(body.data).toMatchObject({ status: 'confirmed', reservedDate: '2026-12-04', timeLabel: '7:00 PM' })
    expect(JSON.stringify([body, (await get('/businesses/a-shop')).body])).not.toMatch(/cashback|ridePerk/i)
  })

  test('is refused for a day or a time that is not on offer, in the reader\'s language', async () => {
    restaurant()
    for (const fields of [{ date: '2026-02-31' }, { date: '2026-12-03' }, { date: '2026-12-05' }, { time: '15:00' }, { guestName: 'A' }, { partySize: 40 }])
      expect((await post('/businesses/a-shop/reservations', booking(fields), visitor)).status, JSON.stringify(fields)).toBe(422)
    const german = await post('/businesses/a-shop/reservations', booking({ guestName: '' }), { ...visitor, 'accept-language': 'de' })
    expect(german.body.message).toBe('Gib den Namen für die Reservierung ein.')
  })
})

describe('the place page', () => {
  test('offers a table only where one can be booked', async () => {
    const { placeViewModel } = await import('../../app/Actions/Business/place-view')
    const takesBookings = async () => placeViewModel((await get('/businesses/a-shop')).body.data).diningProfile.reservationOffer.enabled
    const { businessId } = restaurant()
    expect(await takesBookings()).toBe(true)
    database.connection().query('UPDATE businesses SET is_partner = 0 WHERE id = ?').run(businessId)
    expect(await takesBookings()).toBe(false)
    // Every control that opens the booking form sits behind that answer.
    const body = await Bun.file('resources/partials/place-body.stx').text()
    const gated = [...body.matchAll(/@if \(vm\.diningProfile\.reservationOffer\.enabled\)([\s\S]*?)@endif/g)].map(match => match[1]).join('')
    const opens = /selectPlaceMode\('dineout'\)/g
    expect(gated.match(opens)?.length).toBe(body.match(opens)!.length)
  })
})

describe('the restaurant\'s side', () => {
  test('cancellations use the device language without moving dinner to another time zone', () => {
    const table = { businessName: 'A Shop', reservedDate: '2026-12-04', timeSlot: '19:00' }
    expect(cancellationDetail(table, 'de')).toContain('19:00')
    expect(cancellationDetail(table, 'en')).toMatch(/7:00\sPM/)
  })

  test('pages equal start times without losing guests or leaking other dates', async () => {
    const { businessId, teamId } = restaurant()
    const headers = await staff(teamId)
    database.seed('table_reservations', Array.from({ length: 202 }, (_, index) => ({
      uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Guest', party_size: 2,
      reserved_date: index === 201 ? '2026-12-08' : '2026-12-04', time_slot: '19:00',
      status: 'confirmed', confirmation_code: 'TP-' + index,
    })))
    const path = '/merchant/a-shop/reservations?date=2026-12-04'
    const first = (await get(path, headers)).body.data
    expect(first.reservations).toHaveLength(200)
    const second = (await get(path + '&after=' + encodeURIComponent(first.nextCursor), headers)).body.data
    expect(second.reservations).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.reservations, ...second.reservations].map(row => row.uuid)).size).toBe(201)
    expect((await get('/merchant/a-shop/reservations?date=2026-12-08', headers)).body.data.reservations).toHaveLength(1)
  })

  test('presents active tables once and pages all cancellation history', async () => {
    const { businessId } = restaurant()
    expect((await post('/businesses/a-shop/reservations', booking(), visitor)).status).toBe(201)
    const customerId = database.connection().query<{ customer_id: number }, []>('SELECT customer_id FROM table_reservations').get()!.customer_id
    database.seed('table_reservations', Array.from({ length: 41 }, (_, index) => ({
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, guest_name: 'Guest', party_size: 2,
      reserved_date: '2026-12-08', time_slot: '19:00', status: 'cancelled', confirmation_code: 'TP-' + index,
    })))
    const first = (await get('/reservations/mine', visitor)).body
    expect(first.data).toHaveLength(41)
    expect(first.data[0].status).toBe('confirmed')
    const second = (await get('/reservations/mine?cursor=' + encodeURIComponent(first.next_cursor), visitor)).body
    expect(second.data).toMatchObject([{ status: 'cancelled' }])
    expect(second.next_cursor).toBeNull()
    expect(new Set([...first.data, ...second.data].map(row => row.uuid)).size).toBe(42)
  })

  test('sees who is coming, and walks the booking to its end', async () => {
    const { teamId } = restaurant()
    const headers = await staff(teamId)
    await post('/businesses/a-shop/reservations', booking({ guestPhone: '+1 310 555 0100', notes: 'Window please' }), visitor)

    const { body } = await get('/merchant/a-shop/reservations', headers)
    expect(body.data).toMatchObject({ accepting: true, today: '2026-12-04', reservations: [{ guestName: 'Ana Diner', guestPhone: '+1 310 555 0100', notes: 'Window please', partySize: 2, timeSlot: '19:00' }] })

    const path = `/merchant/a-shop/reservations/${body.data.reservations[0].uuid}/status`
    expect((await post(path, { status: 'eaten' }, headers)).status).toBe(422)
    expect((await post(path, { status: 'completed' }, headers)).status).toBe(409)
    expect((await post(path, { status: 'seated' }, headers)).body.data.status).toBe('seated')
    expect((await post(path, { status: 'cancelled' }, headers)).status).toBe(409)
    expect((await post(path, { status: 'completed' }, headers)).status).toBe(200)
    expect((await get('/merchant/a-shop/reservations', headers)).body.data.reservations).toEqual([])
  })

  test('a guest cannot cancel a table they were seated at in the same moment', async () => {
    restaurant()
    const { body } = await post('/businesses/a-shop/reservations', booking(), visitor)
    const id = Number(body.data.id)
    // The restaurant seats the party between the guest's read and write.
    const update = db.updateTable.bind(db)
    const write = spyOn(db, 'updateTable').mockImplementation(((table: never) => {
      database.connection().query(`UPDATE table_reservations SET status = 'seated' WHERE id = ?`).run(id)
      return update(table)
    }) as never)
    try {
      expect(await cancelTableReservation(id, { visitorToken: visitor['x-visitor'], userId: null })).toMatchObject({ ok: false, status: 409 })
    }
    finally {
      write.mockRestore()
    }
    expect(database.connection().query('SELECT status FROM table_reservations WHERE id = ?').get(id)).toEqual({ status: 'seated' })
  })

  test('is closed to everybody else, and one restaurant cannot move another\'s booking', async () => {
    const { teamId } = restaurant()
    await post('/businesses/a-shop/reservations', booking(), visitor)
    const uuid = database.connection().query<{ uuid: string }, []>('SELECT uuid FROM table_reservations').get()!.uuid
    expect((await get('/merchant/a-shop/reservations')).status).toBe(401)
    expect((await get('/merchant/a-shop/reservations', { authorization: `Bearer ${await signIn([])}` })).status).toBe(403)

    const [otherTeam] = database.seed('teams', [{ name: 'Other', uuid: crypto.randomUUID() }])
    database.seed('businesses', [factory.business({ slug: 'other-shop', is_partner: 1, team_id: otherTeam })])
    const other = await staff(otherTeam!)
    expect((await post(`/merchant/a-shop/reservations/${uuid}/status`, { status: 'cancelled' }, other)).status).toBe(403)
    expect((await post(`/merchant/other-shop/reservations/${uuid}/status`, { status: 'cancelled' }, other)).status).toBe(404)
    expect((await get('/merchant/a-shop/reservations', await staff(teamId, 'kitchen'))).status).toBe(200)
  })

  test('is told on its devices when a table is booked and when it is given back', async () => {
    const { businessId } = restaurant()
    const [phone] = database.seed('push_devices', [{ uuid: crypto.randomUUID(), platform: 'ios', token: 'b'.repeat(64), locale: 'de', active: 1 }])
    database.seed('push_device_kitchens', [{ push_device_id: phone, business_id: businessId }])
    const sent: Array<{ category: string, title: string, body: string }> = []
    setPushTransportForTests(async (_device, payload) => {
      sent.push(payload)
      return { delivered: true }
    })
    try {
      const { body } = await post('/businesses/a-shop/reservations', booking(), visitor)
      const { cancelTableReservation } = await import('../../app/Actions/Dine/reservations')
      expect((await cancelTableReservation(body.data.id, { visitorToken: visitor['x-visitor'], userId: null })).ok).toBe(true)
    }
    finally {
      setPushTransportForTests(null)
    }
    expect(sent.map(alert => [alert.category, alert.title])).toEqual([['reservation', 'Neue Tischreservierung'], ['reservation', 'Tischreservierung storniert']])
    expect(sent[0]!.body).toContain('Ana Diner')
  })

  test('a booking stands even when the alert cannot be sent', async () => {
    const { businessId } = restaurant()
    const [phone] = database.seed('push_devices', [{ uuid: crypto.randomUUID(), platform: 'ios', token: 'c'.repeat(64), active: 1 }])
    database.seed('push_device_kitchens', [{ push_device_id: phone, business_id: businessId }])
    setPushTransportForTests(async () => { throw new Error('offline') })
    try {
      expect((await post('/businesses/a-shop/reservations', booking(), visitor)).status).toBe(201)
    }
    finally {
      setPushTransportForTests(null)
    }
  })
})
