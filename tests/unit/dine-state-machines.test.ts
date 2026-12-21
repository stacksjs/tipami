import { describe, expect, test } from 'bun:test'
import { cancelTableReservation } from '../../app/Actions/Dine/reservations'
import { advanceWaitlistEntry } from '../../app/Actions/Dine/waitlist'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser, seedCustomer } from '../support/fixtures'

/** Reservation and waitlist state machines. */

const database = refreshDatabase()

describe('reservations and waitlists', () => {
  test('reservation and waitlist state machines reject invalid terminal transitions', async () => {
    const bizId = seedMarketAndBusiness(database, 'dine-r2').businessId
    const userId = await seedUser('dine-r2@tipami.test')
    const customerId = await seedCustomer('dine-r2@tipami.test', userId)
    const [resId] = database.seed('table_reservations', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      customer_id: customerId,
      guest_name: 'Guest',
      party_size: 2,
      reserved_date: '2026-12-20',
      time_slot: '19:00',
      confirmation_code: 'TIP-R201',
      status: 'completed',
    }])
    const cancelRes = await cancelTableReservation(Number(resId), { visitorToken: null, userId })
    expect(cancelRes).toMatchObject({ ok: false, status: 409 })

    const waitUuid = crypto.randomUUID()
    database.seed('waitlist_entries', [{
      uuid: waitUuid,
      business_id: bizId,
      customer_id: customerId,
      guest_name: 'Guest',
      party_size: 2,
      status: 'seated',
    }])
    const waitRes = await advanceWaitlistEntry('dine-r2', waitUuid, 'notified')
    expect(waitRes).toMatchObject({ ok: false, status: 409 })
  })
})
