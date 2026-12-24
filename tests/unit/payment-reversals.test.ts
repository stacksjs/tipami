import type { ReversalReader } from '../../app/Actions/Payment/reversals'
import type { OrderRefundProvider } from '../../app/Actions/Order/refund'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { describe, expect, test } from 'bun:test'
import { marketplaceOverview } from '../../app/Actions/Admin/marketplace-overview'
import { statementFor } from '../../app/Actions/Money/statements'
import { recordOrderCancellation } from '../../app/Actions/Order/cancel'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { markReversalHandled, openPaymentReversals, paymentWasReversed, recordReversalEvent } from '../../app/Actions/Payment/reversals'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/** Disputes, and refunds made in the Stripe dashboard: money that leaves without Tipami asking for it. */

const database = refreshDatabase()

function paidOrder() {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({ name: 'Pier Kitchen', slug: 'pier', market_id: marketId, is_partner: 1 })])
  const uuid = crypto.randomUUID()
  const [orderId] = database.seed('orders', [{ uuid, business_id: businessId, order_type: 'PICKUP', status: 'DELIVERED', currency: 'usd', total_amount: 2500, subtotal_cents: 2500 }])
  database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: orderId, transaction_id: 'pi_paid', payment_provider: 'stripe', method: 'creditCard', amount: 2500, currency: 'USD', status: 'succeeded' }])
  database.seed('ledger_entries', [{ uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: 2500, currency: 'usd', external_reference: '' }])
  return { orderId: orderId!, businessId: businessId!, uuid }
}

type Dispute = Awaited<ReturnType<ReversalReader['dispute']>>
type Refund = Awaited<ReturnType<ReversalReader['refund']>>

const reader = (dispute: Partial<Dispute>, refund: Partial<Refund> = {}) => async (): Promise<ReversalReader> => ({
  dispute: async id => ({ id, amount: 2500, currency: 'usd', status: 'needs_response', reason: 'fraudulent', payment_intent: 'pi_paid', evidence_details: { due_by: 1_800_000_000 }, ...dispute }) as Dispute,
  refund: async id => ({ id, amount: 700, currency: 'usd', status: 'succeeded', reason: null, payment_intent: 'pi_paid', metadata: {}, ...refund }) as Refund,
})
const event = (type: string, object: Record<string, unknown>) => ({ type, data: { object } }) as unknown as Parameters<typeof recordReversalEvent>[0]
const platformCents = async () => (await statementFor('platform', 0, 'usd'))?.balanceCents ?? 0

describe('money Stripe takes back', () => {
  test('a dispute is held by the platform once, reviewed, and returned when it is won', async () => {
    const { orderId, businessId } = paidOrder()
    const created = event('charge.dispute.created', { id: 'du_1' })
    // An inquiry holds nothing yet.
    await recordReversalEvent(created, reader({ status: 'warning_needs_response' }))
    expect(await paymentWasReversed(orderId)).toBe(false)
    assertDatabaseCount('ledger_entries', 1)

    await recordReversalEvent(created, reader({}))
    await recordReversalEvent(event('charge.dispute.funds_withdrawn', { id: 'du_1' }), reader({}))
    expect(await platformCents()).toBe(-2500)
    expect(await statementFor('business', businessId)).toMatchObject({ balanceCents: 2500 })
    expect(await paymentWasReversed(orderId)).toBe(true)
    const [open] = await openPaymentReversals()
    expect(open).toMatchObject({ kind: 'dispute', orderId, businessName: 'Pier Kitchen', withdrawnCents: 2500, evidenceDueAt: 1_800_000_000 })
    expect((await marketplaceOverview()).reversals).toBe(1)

    const [operator] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    expect(await markReversalHandled(open!.id, operator!)).toBe(true)
    expect(await markReversalHandled(open!.id, operator!)).toBe(false)
    expect(await openPaymentReversals()).toEqual([])

    // The outcome is news, so it comes back to the queue.
    await recordReversalEvent(event('charge.dispute.closed', { id: 'du_1' }), reader({ status: 'won' }))
    expect(await openPaymentReversals()).toMatchObject([{ status: 'won', withdrawnCents: 0 }])
    expect(await platformCents()).toBe(0)
    assertDatabaseCount('payment_reversals', 1)
  })

  test('a refund made in Stripe is recorded, one Tipami made is not', async () => {
    const { orderId } = paidOrder()
    const mine = { tipamiOrderIssue: crypto.randomUUID() }
    await recordReversalEvent(event('refund.created', { id: 're_mine', metadata: mine }), reader({}, { metadata: mine }))
    assertDatabaseCount('payment_reversals', 0)

    await recordReversalEvent(event('refund.created', { id: 're_theirs', metadata: {} }), reader({}))
    assertDatabaseHas('payment_reversals', { stripe_reference: 're_theirs', order_id: orderId, withdrawn_cents: 700 })
    expect(await platformCents()).toBe(-700)
    await recordReversalEvent(event('refund.failed', { id: 're_theirs', metadata: {} }), reader({}, { status: 'failed' }))
    expect(await platformCents()).toBe(0)
  })

  describe('on an order that is cancelled', () => {
    const inStripe = { id: 're_theirs', amount: 700, currency: 'usd', status: 'succeeded', payment_intent: 'pi_paid', metadata: {} }
    const cancel = (orderId: number) => db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())

    /** Run the cancellation's refund against a Stripe that already holds `refunds`. What it asked for. */
    async function refundRest(orderId: number, uuid: string, refunds: Array<Record<string, unknown>>) {
      const asked: number[] = []
      const intent = { id: 'pi_paid', livemode: false, amount: 2500, amount_received: 2500, currency: 'usd', status: 'succeeded', metadata: { orderId: String(orderId), orderUuid: uuid } }
      const provider = {
        intent: async () => intent, cancel: async () => intent, refunds: async () => refunds,
        async refund(_: unknown, amount: number, cancellation: string) {
          asked.push(amount)
          refunds.push({ ...inStripe, id: 're_ours', amount, metadata: { tipamiCancellationId: cancellation } })
          return refunds.at(-1)
        },
      } as unknown as OrderRefundProvider
      const { id } = await db.selectFrom('delivery_cancellations').select('id').executeTakeFirstOrThrow()
      await reconcileOrderCancellation(Number(id), 0, async () => provider)
      return asked
    }
    const ledgerCents = () => database.connection().query<{ cents: number }, []>('SELECT SUM(amount_cents) AS cents FROM ledger_entries').get()!.cents

    test('a refund made in Stripe first is part of the full refund, not on top of it', async () => {
      const { orderId, uuid } = paidOrder()
      await recordReversalEvent(event('refund.created', { id: 're_theirs', metadata: {} }), reader({}))
      expect(await platformCents()).toBe(-700)
      await cancel(orderId)
      expect(await refundRest(orderId, uuid, [inStripe])).toEqual([1800])
      expect(await platformCents()).toBe(0)
      expect(ledgerCents()).toBe(0)
      // Heard again, it changes nothing.
      await recordReversalEvent(event('refund.updated', { id: 're_theirs', metadata: {} }), reader({}))
      expect(ledgerCents()).toBe(0)
    })

    test('a cancellation an operator refunded in Stripe costs nothing more', async () => {
      const { orderId } = paidOrder()
      await cancel(orderId)
      await recordReversalEvent(event('refund.created', { id: 're_theirs', metadata: {} }), reader({}, { amount: 2500 }))
      expect(ledgerCents()).toBe(0)
      expect(await openPaymentReversals()).toMatchObject([{ withdrawnCents: 2500 }])
    })

    test('a dispute costs only what Tipami had already sent back, until it is won', async () => {
      const { orderId, uuid } = paidOrder()
      await cancel(orderId)
      await recordReversalEvent(event('charge.dispute.created', { id: 'du_1' }), reader({}))
      // The buyer has the money from their bank instead of from a refund.
      expect(ledgerCents()).toBe(0)
      // The refund had gone out as well, and is only now confirmed: the money left twice.
      expect(await refundRest(orderId, uuid, [])).toEqual([2500])
      expect(ledgerCents()).toBe(-2500)
      await recordReversalEvent(event('charge.dispute.closed', { id: 'du_1' }), reader({ status: 'won' }))
      expect(ledgerCents()).toBe(0)
    })
  })

  test('a payment Tipami has no order for is still shown to the operator', async () => {
    await recordReversalEvent(event('charge.dispute.created', { id: 'du_share' }), reader({ payment_intent: 'pi_subscription' }))
    expect(await openPaymentReversals()).toMatchObject([{ orderId: null, tabId: null, reference: 'du_share' }])
  })
})
