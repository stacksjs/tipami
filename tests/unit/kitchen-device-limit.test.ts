import { afterEach, expect, test } from 'bun:test'
import { notifyKitchenOrder, registerPushDevice, setPushTransportForTests, unregisterPushDevice } from '../../app/Actions/Notify/dispatch'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'

const database = refreshDatabase()

afterEach(() => setPushTransportForTests(null))

test('a kitchen keeps its ten newest phones without disconnecting the oldest phone from its other kitchen', async () => {
  const first = seedMarketAndBusiness(database, 'first-kitchen').businessId
  const second = seedMarketAndBusiness(database, 'second-kitchen').businessId
  const deviceId = crypto.randomUUID()
  const sharedToken = "shared-kitchen's-phone?1"
  const shared = await registerPushDevice({ deviceId, token: sharedToken, platform: 'ios', businessIds: [first, second] })
  expect(shared.ok).toBe(true)

  const newerTokens = Array.from({ length: 10 }, () => crypto.randomUUID())
  for (const token of newerTokens) {
    const registered = await registerPushDevice({ token, platform: 'ios', businessIds: [first] })
    expect(registered.ok).toBe(true)
  }

  const received: string[] = []
  setPushTransportForTests(async (device) => {
    received.push(device.token)
    return { delivered: true }
  })
  const order = { orderId: 1, orderType: 'PICKUP', itemCount: 1 }
  await notifyKitchenOrder(first, order)
  expect(received.sort()).toEqual(newerTokens.sort())

  received.length = 0
  await notifyKitchenOrder(second, order)
  expect(received).toEqual([sharedToken])

  expect(await unregisterPushDevice({ deviceId })).toEqual({ ok: true })
  expect((await notifyKitchenOrder(second, order)).sent).toBe(0)
  expect((await notifyKitchenOrder(first, order)).sent).toBe(10)
})
