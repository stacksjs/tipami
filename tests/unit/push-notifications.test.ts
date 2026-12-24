import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { resetRoadRoutingState } from '../../app/Actions/Delivery/road-routing'
import { notifyBuyerOrderMilestone, setPushTransportForTests, registerPushDevice, unregisterPushDevice } from '../../app/Actions/Notify/dispatch'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser, seedCustomer } from '../support/fixtures'

/** Push devices that cannot be hijacked, and milestones that reach every platform. */

const database = refreshDatabase()

describe('push notifications', () => {
  beforeEach(() => {
    resetRoadRoutingState()
  })

  afterEach(() => {
    setPushTransportForTests(null)
    resetRoadRoutingState()
  })

  test('notifyBuyerOrderMilestone delivers push to iOS and Android devices without dropping categories', async () => {
    const custId = await seedCustomer('push@tipami.test', null, 'Push Diner')

    await db.insertInto('push_devices').values([
      { uuid: crypto.randomUUID(), customer_id: Number(custId), platform: 'ios', token: 'ios-device-token-1234567890', locale: 'en', active: 1 },
      { uuid: crypto.randomUUID(), customer_id: Number(custId), platform: 'android', token: 'android-device-token-1234567890', locale: 'de', active: 1 },
    ] as never).execute()

    const delivered: Array<{ platform: string, category: string }> = []
    setPushTransportForTests(async (device, payload) => {
      delivered.push({ platform: device.platform, category: payload.category })
      return { delivered: true }
    })

    const res = await notifyBuyerOrderMilestone({
      orderId: 99,
      customerId: Number(custId),
      trackingToken: '',
      businessName: 'Tipami Test',
      stage: 'ready',
      headline: 'Your table is ready',
      detail: 'Head to the host stand.',
    })
    expect(res.pushSent).toBe(2)
    expect(delivered.map(d => d.platform).sort()).toEqual(['android', 'ios'])
  })

  test('registerPushDevice protects kitchen and user tokens from hijacking and supports unregister', async () => {
    const bizId = seedMarketAndBusiness(database, 'push-r2').businessId
    const userA = await seedUser('push-a@tipami.test')
    const userB = await seedUser('push-b@tipami.test')
    const token = 'a'.repeat(48)

    expect(await registerPushDevice({ token, platform: 'ios' })).toMatchObject({ ok: false })
    expect(await registerPushDevice({ token, platform: 'ios', businessIds: [bizId] })).toMatchObject({ ok: true })
    expect(await registerPushDevice({ token, platform: 'ios', userId: userB })).toMatchObject({ ok: false })

    const userToken = 'b'.repeat(48)
    expect(await registerPushDevice({ token: userToken, platform: 'ios', userId: userA })).toMatchObject({ ok: true })
    expect(await registerPushDevice({ token: userToken, platform: 'ios', userId: userB })).toMatchObject({ ok: false })
    expect(await unregisterPushDevice({ token: userToken, platform: 'ios', userId: userA })).toMatchObject({ ok: true })
  })
})
