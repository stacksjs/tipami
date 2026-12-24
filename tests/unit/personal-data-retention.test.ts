import { beforeEach, describe, expect, test } from 'bun:test'
import { clearOldPersonalData, personalDataRetentionDays } from '../../app/Actions/Account/retention'
import { assertDatabaseHas, refreshDatabase } from '../support/database'
import { seedCustomer, seedMarketAndBusiness } from '../support/fixtures'

const database = refreshDatabase()
const NOW = new Date('2026-12-22T12:00:00Z')
const OLD = '2026-01-10 12:00:00'
const RECENT = '2026-12-10 12:00:00'
let businessId = 0
let customerId = 0

beforeEach(async () => {
  businessId = seedMarketAndBusiness(database, 'shop', { is_partner: 1 }).businessId
  customerId = await seedCustomer('guest@gmx.de')
})

function order(uuid: string, status: string, created_at: string, more = {}) {
  return database.seed('orders', [{ uuid, business_id: businessId, customer_id: customerId, status, total_amount: 2000, currency: 'usd', order_type: 'DELIVERY', contact_phone: '+13105550123', delivery_instructions: 'code 44', created_at, ...more }])[0]!
}
const waiting = (uuid: string, status: string, created_at: string) => ({ uuid, business_id: businessId, guest_name: 'Maya', contact_phone: '+13105550123', party_size: 2, quoted_wait_minutes: 5, status, created_at })
const claim = (uuid: string, status: string, created_at: string) => ({ uuid, business_id: businessId, status, claimant_name: 'Maya', claimant_email: 'maya@gmx.de', created_at })

describe('clearing old personal data', () => {
  test('is off unless a safe period is set', async () => {
    expect([undefined, '', 0, '0'].map(personalDataRetentionDays)).toEqual([null, null, null, null])
    expect([7, 29, -5, 45.5, 'soon'].map(personalDataRetentionDays)).toEqual([null, null, null, null, null])
    expect([30, '365'].map(personalDataRetentionDays)).toEqual([30, 365])
    order('old', 'DELIVERED', OLD)
    expect(await clearOldPersonalData(null, NOW)).toEqual({})
    assertDatabaseHas('orders', { uuid: 'old', contact_phone: '+13105550123' })
  })

  test('clears what is finished and old, and nothing recent or still open', async () => {
    const where = { delivery_address: 'Hidden Lane 7', delivery_latitude: 34.05, delivery_longitude: -118.24, dropoff_pin_latitude: 34.05, dropoff_pin_longitude: -118.24, gift_recipient: 'Ana' }
    const finished = order('old', 'DELIVERED', OLD, where)
    order('pickup', 'COMPLETED', OLD, { contact_phone: null, delivery_instructions: null, ...where })
    order('recent', 'DELIVERED', RECENT)
    order('late', 'DELIVERED', OLD, { delivered_at: RECENT })
    order('open', 'PROCESSING', OLD)
    const disputed = order('disputed', 'DELIVERED', OLD)
    database.seed('order_issues', [{ uuid: 'issue', order_id: disputed, customer_id: customerId, category: 'missing' }])
    database.seed('order_messages', [{ uuid: 'message', order_id: finished, sender: 'buyer', body: 'I am at Hidden Lane 7' }])
    database.seed('waitlist_entries', [waiting('seated', 'seated', OLD), waiting('waiting', 'waiting', OLD), waiting('new', 'seated', RECENT)])
    database.seed('claims', [claim('decided', 'rejected', OLD), claim('undecided', 'pending', OLD)])

    expect(await clearOldPersonalData(90, NOW)).toEqual({ waitlist_entries: 1, claims: 1, orders: 2, order_messages: 1 })

    assertDatabaseHas('orders', { uuid: 'old', status: 'DELIVERED', total_amount: 2000, contact_phone: null, delivery_instructions: null, ...Object.fromEntries(Object.keys(where).map(column => [column, null])) })
    assertDatabaseHas('orders', { uuid: 'pickup', delivery_address: null })
    for (const uuid of ['recent', 'late', 'open', 'disputed'])
      assertDatabaseHas('orders', { uuid, contact_phone: '+13105550123' })
    assertDatabaseHas('waitlist_entries', { uuid: 'seated', guest_name: '', party_size: 2 })
    assertDatabaseHas('waitlist_entries', { uuid: 'waiting', guest_name: 'Maya' })
    assertDatabaseHas('waitlist_entries', { uuid: 'new', guest_name: 'Maya' })
    assertDatabaseHas('claims', { uuid: 'undecided', claimant_email: 'maya@gmx.de' })
    expect(await clearOldPersonalData(90, NOW)).toEqual({})
  })

  test('keeps a partner request nobody has answered', async () => {
    const inquiry = (status: string) => ({ status, contact_name: 'Maya', contact_email: `${status}@gmx.de`, business_name: 'Ramen', created_at: OLD })
    database.seed('partner_inquiries', [inquiry('new'), inquiry('contacted'), inquiry('approved'), inquiry('declined')])
    expect(await clearOldPersonalData(90, NOW)).toEqual({ partner_inquiries: 2 })
    for (const status of ['new', 'contacted'])
      assertDatabaseHas('partner_inquiries', { status, contact_name: 'Maya' })
  })

  test('clears bookings by the day of the table, not the day of the booking', async () => {
    const booking = (uuid: string, reserved_date: string) => ({ uuid, business_id: businessId, guest_name: 'Maya', guest_phone: '+13105550123', party_size: 2, reserved_date, time_slot: '18:00', status: 'confirmed', confirmation_code: uuid, notes: 'window', created_at: OLD })
    database.seed('table_reservations', [booking('past', '2026-02-01'), booking('future', '2027-02-01')])
    expect(await clearOldPersonalData(90, NOW)).toEqual({ table_reservations: 1 })
    assertDatabaseHas('table_reservations', { uuid: 'past', guest_name: '', guest_phone: '', notes: '' })
    assertDatabaseHas('table_reservations', { uuid: 'future', guest_name: 'Maya' })
  })
})
