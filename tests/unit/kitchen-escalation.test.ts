import { afterEach, describe, expect, test } from 'bun:test'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import SendKitchenEscalation from '../../app/Jobs/SendKitchenEscalation'
import { escalateUnacknowledgedOrders, sendKitchenEscalation } from '../../app/Actions/Merchant/kitchen-ops'
import { setPushTransportForTests } from '../../app/Actions/Notify/dispatch'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

afterEach(() => setPushTransportForTests(null))

function seedStaleOrder(extra: Record<string, unknown> = {}): { orderId: number, businessId: number } {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({ is_partner: 1, market_id: marketId })])
  const [orderId] = database.seed('orders', [{
    uuid: crypto.randomUUID(),
    business_id: businessId,
    market_id: marketId,
    status: 'PENDING',
    order_type: 'PICKUP',
    subtotal_cents: 1500,
    total_amount: 1500,
    currency: 'usd',
    tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
    created_at: new Date(Date.now() - 6 * 60_000).toISOString().replace('T', ' ').slice(0, 19),
    ...extra,
  }])
  database.seed('push_devices', [{ uuid: crypto.randomUUID(), business_id: businessId, platform: 'ios', token: `tok-${crypto.randomUUID()}` }])

  return { orderId: Number(orderId), businessId: Number(businessId) }
}

function escalationJobs(): Array<{ queue: string, payload: string }> {
  return database.connection()
    .query<{ queue: string, payload: string }, []>(`SELECT queue, payload FROM jobs WHERE payload LIKE '%"jobName":"SendKitchenEscalation"%'`)
    .all()
}

describe('kitchen escalation', () => {
  test('two overlapping sweeps escalate an order once and queue one page', async () => {
    const { orderId } = seedStaleOrder()

    const [first, second] = await Promise.all([escalateUnacknowledgedOrders(), escalateUnacknowledgedOrders()])

    expect([...first.escalatedOrderIds, ...second.escalatedOrderIds]).toEqual([orderId])
    const jobs = escalationJobs()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.queue).toBe('order-activity')
    expect(JSON.parse(jobs[0]!.payload).payload).toEqual({ orderId })
  })

  test('the claim and its page commit together', async () => {
    // The claim relies on a job written inside the claiming transaction being
    // undone with it, so a page can never exist without its claim, nor a claim
    // without its page.
    await expect(db.transaction(async () => {
      await storeJob('SendKitchenEscalation', { queue: 'order-activity', payload: { orderId: 1 } })
      throw new Error('rolled back')
    }, sqliteWriteOptions())).rejects.toThrow('rolled back')

    expect(escalationJobs()).toHaveLength(0)
  })

  test('the page is sent by the job, not the sweep', async () => {
    const { orderId, businessId } = seedStaleOrder()
    const sent: unknown[] = []
    setPushTransportForTests(async (_device, payload) => {
      sent.push(payload.data)
      return { delivered: true }
    })

    await escalateUnacknowledgedOrders()
    expect(sent).toEqual([])

    const result = await SendKitchenEscalation.handle!({ orderId })
    expect(result).toEqual({ sent: 1 })
    expect(sent).toEqual([{ orderId, businessId }])
  })

  test('a send that reaches no device is retried by throwing', async () => {
    const { orderId } = seedStaleOrder()
    setPushTransportForTests(async () => ({ delivered: false }))

    await expect(sendKitchenEscalation({ orderId })).rejects.toThrow('retrying')
  })

  test('a dead token is not retried', async () => {
    const { orderId } = seedStaleOrder()
    setPushTransportForTests(async () => ({ delivered: false, invalid: true }))

    expect(await sendKitchenEscalation({ orderId })).toEqual({ sent: 0 })
  })

  test('an order the kitchen acknowledged before the page went out is not paged', async () => {
    const { orderId } = seedStaleOrder()
    const sent: unknown[] = []
    setPushTransportForTests(async (_device, payload) => {
      sent.push(payload)
      return { delivered: true }
    })

    await escalateUnacknowledgedOrders()
    await db.updateTable('orders').set({ kitchen_acknowledged_at: new Date().toISOString() } as never).where('id', '=', orderId).execute()

    expect(await sendKitchenEscalation({ orderId })).toEqual({ sent: 0, skipped: 'resolved' })
    expect(sent).toEqual([])
  })
})
