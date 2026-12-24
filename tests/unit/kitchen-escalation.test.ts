import { afterEach, describe, expect, test } from 'bun:test'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { mail, onMailSent } from '@stacksjs/email'
import { JobPermanentFailError } from '@stacksjs/queue'
import { storeJob } from '@stacksjs/queue/utils'
import SendKitchenEscalation from '../../app/Jobs/SendKitchenEscalation'
import SendKitchenOrderPush from '../../app/Jobs/SendKitchenOrderPush'
import { announceKitchenOrders, escalateUnacknowledgedOrders, sendKitchenEscalation } from '../../app/Actions/Merchant/kitchen-ops'
import { setPushTransportForTests } from '../../app/Actions/Notify/dispatch'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

const send = mail.send
let stopWatching: (() => void) | undefined

afterEach(() => {
  setPushTransportForTests(null)
  mail.send = send
  stopWatching?.()
  stopWatching = undefined
})

function seedKitchenPhone(businessId: number): void {
  const [device] = database.seed('push_devices', [{ uuid: crypto.randomUUID(), platform: 'ios', token: `tok-${crypto.randomUUID()}` }])
  database.seed('push_device_kitchens', [{ push_device_id: device, business_id: businessId }])
}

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
  seedKitchenPhone(Number(businessId))

  return { orderId: Number(orderId), businessId: Number(businessId) }
}

function queued(jobName: string): Array<{ queue: string, payload: string }> {
  return database.connection()
    .query<{ queue: string, payload: string }, [string]>('SELECT queue, payload FROM jobs WHERE payload LIKE ?')
    .all(`%"jobName":"${jobName}"%`)
}

const escalationJobs = () => queued('SendKitchenEscalation')

/** Somebody who owns the restaurant, at an address mail can reach or at a demo one. */
function seedOwner(businessId: number, email: string): void {
  const [teamId] = database.seed('teams', [{ name: 'Kitchen' }])
  const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Owner', email, password: 'x' }])
  database.seed('team_members', [{ uuid: crypto.randomUUID(), team_id: teamId, user_id: userId, role: 'owner', status: 'active' }])
  database.connection().run('UPDATE businesses SET team_id = ? WHERE id = ?', [Number(teamId), businessId])
}

/** The emails that really left through the mailer. */
function watchMail(): Array<{ to: unknown, subject: string }> {
  const sent: Array<{ to: unknown, subject: string }> = []
  stopWatching = onMailSent(({ message }) => { sent.push({ to: message.to, subject: String(message.subject) }) })
  return sent
}

function seedFarmBox(orderId: number): void {
  database.seed('csa_boxes', [{ uuid: crypto.randomUUID(), order_id: orderId, packing_date: '2026-12-23', plan_name: 'Half share', feeds: '2', cadence: 'weekly' }])
}

describe('the new order push', () => {
  test('rings once for an order that is the kitchen\'s to make, however often it is looked for', async () => {
    const { orderId, businessId } = seedStaleOrder()
    const rung: unknown[] = []
    setPushTransportForTests(async (_device, payload) => {
      rung.push({ category: payload.category, data: payload.data })
      return { delivered: true }
    })

    const [first, second] = await Promise.all([announceKitchenOrders(), announceKitchenOrders()])
    expect([...first.announcedOrderIds, ...second.announcedOrderIds]).toEqual([orderId])
    expect((await announceKitchenOrders()).announcedOrderIds).toEqual([])
    const jobs = queued('SendKitchenOrderPush')
    expect(jobs).toHaveLength(1)
    expect(JSON.parse(jobs[0]!.payload).payload).toEqual({ orderId })

    expect(await SendKitchenOrderPush.handle!({ orderId })).toEqual({ sent: 1 })
    expect(rung).toEqual([{ category: 'kitchen_order', data: { orderId, businessId } }])
  })

  test('waits for the money', async () => {
    const { orderId } = seedStaleOrder({ requires_checkout_payment: 1, checkout_wallet_cents: 0 })
    expect((await announceKitchenOrders()).announcedOrderIds).toEqual([])

    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: 1500, currency: 'usd', status: 'succeeded',
      payment_provider: 'stripe', transaction_id: 'pi_paid', method: 'creditCard',
    }])
    expect((await announceKitchenOrders()).announcedOrderIds).toEqual([orderId])
  })

  test('waits until a scheduled order is due to be started', async () => {
    const pickup = new Date(Date.now() + 3 * 3_600_000)
    const { orderId } = seedStaleOrder({ scheduled_for: pickup.toISOString() })
    expect((await announceKitchenOrders()).announcedOrderIds).toEqual([])
    expect((await announceKitchenOrders(new Date(pickup.getTime() - 60_000))).announcedOrderIds).toEqual([orderId])
  })

  test('leaves out what the kitchen has started, and farm boxes', async () => {
    seedStaleOrder({ kitchen_acknowledged_at: new Date().toISOString() })
    seedStaleOrder({ status: 'PROCESSING' })
    seedFarmBox(seedStaleOrder().orderId)
    expect((await announceKitchenOrders()).announcedOrderIds).toEqual([])
  })

  test('a kitchen with no phone signed up has nothing queued, then or later', async () => {
    const { orderId, businessId } = seedStaleOrder()
    database.connection().run('DELETE FROM push_device_kitchens WHERE business_id = ?', [businessId])
    expect((await announceKitchenOrders()).announcedOrderIds).toEqual([orderId])
    seedKitchenPhone(Number(businessId))
    await announceKitchenOrders()
    expect(queued('SendKitchenOrderPush')).toEqual([])
  })

  test('is not sent once the kitchen has the order in hand, and is tried again when it failed', async () => {
    const { orderId } = seedStaleOrder()
    setPushTransportForTests(async () => ({ delivered: false }))
    await expect(SendKitchenOrderPush.handle!({ orderId })).rejects.toThrow('retrying')
    await db.updateTable('orders').set({ kitchen_acknowledged_at: new Date().toISOString() } as never).where('id', '=', orderId).execute()
    expect(await SendKitchenOrderPush.handle!({ orderId })).toEqual({ sent: 0, skipped: 'resolved' })
  })
})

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

  test('an escalation no device hears goes to the owner by email, once', async () => {
    const { orderId, businessId } = seedStaleOrder()
    seedOwner(businessId, 'owner@kitchen.example.com')
    const sent = watchMail()

    // A device that is only out of reach for now still leaves the kitchen untold now.
    setPushTransportForTests(async () => ({ delivered: false }))
    expect(await sendKitchenEscalation({ orderId })).toEqual({ sent: 0, emailed: 1 })
    setPushTransportForTests(async () => ({ delivered: false, invalid: true }))
    expect(await sendKitchenEscalation({ orderId })).toEqual({ sent: 0, emailed: 1 })

    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent[0]!.to)).toContain('owner@kitchen.example.com')
    expect(sent[0]!.subject).toContain(`order #${orderId} is waiting`)
  })

  test('a device that heard it leaves the owner\'s inbox alone', async () => {
    const { orderId, businessId } = seedStaleOrder()
    seedOwner(businessId, 'owner@kitchen.example.com')
    const sent = watchMail()
    setPushTransportForTests(async () => ({ delivered: true }))

    expect(await sendKitchenEscalation({ orderId })).toEqual({ sent: 1 })
    expect(sent).toEqual([])
  })

  test('an owner\'s email that failed is tried again', async () => {
    const { orderId, businessId } = seedStaleOrder()
    seedOwner(businessId, 'owner@kitchen.example.com')
    mail.send = async () => { throw new Error('mail server away') }
    setPushTransportForTests(async () => ({ delivered: false, invalid: true }))

    await expect(sendKitchenEscalation({ orderId })).rejects.toThrow('retrying')
  })

  test('an escalation nobody could be told of fails for good instead of counting as sent', async () => {
    const { orderId, businessId } = seedStaleOrder()
    seedOwner(businessId, 'owner@kitchen.invalid')
    const sent = watchMail()
    setPushTransportForTests(async () => ({ delivered: false, invalid: true }))

    await expect(sendKitchenEscalation({ orderId })).rejects.toBeInstanceOf(JobPermanentFailError)
    expect(sent).toEqual([])
  })

  test('a farm box is packed on its day, so nobody is paged about it', async () => {
    const { orderId, businessId } = seedStaleOrder()
    seedFarmBox(orderId)
    seedOwner(businessId, 'owner@kitchen.example.com')
    const sent = watchMail()

    expect(await sendKitchenEscalation({ orderId })).toEqual({ sent: 0, skipped: 'farm_box' })
    expect(sent).toEqual([])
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
