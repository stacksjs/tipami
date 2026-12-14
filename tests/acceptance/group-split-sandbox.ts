import { strict as assert } from 'node:assert'
import { test } from 'bun:test'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import { reconcileAbandonedGroupCards } from '../../app/Actions/Order/group-abandonment'
import { putGroupLines, startGroupOrder } from '../../app/Actions/Order/group'
import { enableGroupSplitPay, groupSplitSummary, myGroupCheckout, prepareGroupCard } from '../../app/Actions/Order/group-split'
import { advanceOrder, boardFor } from '../../app/Actions/Merchant/board'
import { findCancellation } from '../../app/Actions/Order/cancel'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { placePaidGroupOrder, previewOrder } from '../../app/Actions/Order/place'
import { sandboxKeys } from '../../app/Actions/Payment/sandbox'
import { factory, refreshDatabase } from '../support/database'

// Run explicitly from the main-only group payment workflow. This exercises the
// provider boundary with disposable orders, never a hosted customer's basket.
const database = refreshDatabase()
for (const currency of ['usd', 'eur']) {
  test(`verify both ${currency} shares against Stripe and refund the test cards`, async () => {
    const inclusive = currency === 'eur'
    const [marketId] = database.seed('markets', [factory.market({
      currency, tax_mode: inclusive ? 'inclusive' : 'exclusive', default_tax_rate: inclusive ? 19 : 9.5,
      country_code: inclusive ? 'DE' : 'US',
    })])
    const businessSlug = 'group-lunch'
    const [businessId] = database.seed('businesses', [factory.business({
      slug: businessSlug, is_partner: 1, offers_pickup: 1, market_id: marketId,
    })])
    const [dish] = database.seed('products', [factory.product({ name: 'Soup', price: 701, business_id: businessId })])
    const host = { visitorToken: crypto.randomUUID().replaceAll('-', ''), userId: null }
    const guest = { visitorToken: crypto.randomUUID().replaceAll('-', ''), userId: null }
    const group = await startGroupOrder(host, { businessSlug, name: 'Sam' })
    assert(group.ok)
    const { code } = group.data
    for (const [viewer, name] of [[host, 'Sam'], [guest, 'Alex']] as const)
      assert((await putGroupLines(code, viewer, { name, lines: [{ productId: dish, quantity: 1 }] })).ok)

    const quote = await previewOrder({ ...host, businessSlug, groupCode: code, lines: [], fulfilment: 'pickup' })
    assert(quote.ok && quote.pricing.taxCents > 0)
    const setup = await enableGroupSplitPay(code, host, { fulfilment: 'pickup', expectedTotalCents: quote.pricing.totalCents })
    assert(setup.ok)
    const { shares, totalCents } = setup.summary
    assert.equal(shares.length, 2)
    assert.equal(totalCents, quote.pricing.totalCents)
    assert.equal(shares.reduce((sum, s) => sum + s.taxShareCents, 0), inclusive ? 0 : quote.pricing.taxCents)
    assert(shares.every(s => s.currency === currency))

    const keys = sandboxKeys()
    assert(!('reason' in keys) && keys.secret === process.env.STRIPE_SECRET_KEY && process.env.TIPAMI_GROUP_SANDBOX === '1',
      'Group share verification requires explicit sandbox mode and a Stripe test key pair')
    const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
    const charges = new Map<string, number>()
    let taxOnReceipts = 0
    try {
      const original = shares.find(share => share.memberName === 'Sam')!
      const started = await prepareGroupCard(code, original.uuid, host)
      assert(started.ok && started.state === 'ready')
      const canceled = await prepareGroupCard(code, original.uuid, host, undefined, 'cancel')
      assert(canceled.ok && canceled.state === 'canceled')
      assert(!canceled.summary.shares.some(share => share.uuid === original.uuid))
      assert.equal((await stripe.paymentIntents.retrieve(started.intentId)).status, 'canceled')
      for (const share of canceled.summary.shares) {
        const viewer = share.memberName === 'Sam' ? host : guest
        const resume = () => prepareGroupCard(code, share.uuid, viewer)
        const card = await resume()
        assert(card.ok && card.state === 'ready')
        const retry = await resume()
        assert(retry.ok && retry.state === 'ready' && retry.intentId === card.intentId && retry.clientSecret === card.clientSecret)
        const intent = await stripe.paymentIntents.confirm(card.intentId, {
          payment_method: share.memberName === 'Sam' ? 'pm_card_visa' : 'pm_card_mastercard',
        }, { idempotencyKey: stacksIdempotencyKey('tipami.test.group.confirm', share.uuid) })
        assert.equal(intent.livemode, false)
        assert.equal(intent.status, 'succeeded')
        charges.set(intent.id, share.amountCents)
        // No browser callback. A new visit must discover the completed card.
        const result = await resume()
        assert(result.ok && result.state === 'paid')
        assert.deepEqual(await resume(), result)
        const mine = await myGroupCheckout(code, viewer)
        assert(mine.ok && mine.data.receipt && mine.data.share)
        assert.equal(mine.data.receipt.reference, share.uuid)
        assert.equal(mine.data.receipt.amountCents, share.amountCents)
        assert.equal(mine.data.receipt.currency, currency)
        assert.equal(mine.data.items.length, 1)
        taxOnReceipts += mine.data.includedTaxCents + mine.data.share.taxShareCents
        assert.equal(result.summary.remainingCents, totalCents - [...charges.values()].reduce((sum, cents) => sum + cents, 0))
      }
      assert.equal(charges.size, 2)
      assert.equal(taxOnReceipts, quote.pricing.taxCents)
      assert.equal((await groupSplitSummary(code))?.allPaid, true)
      const placed = await placePaidGroupOrder(code, host)
      assert(placed.ok, 'Both verified shares should place the group order')
      const replay = await placePaidGroupOrder(code, host)
      assert(replay.ok && replay.replayed && replay.orderId === placed.orderId)
      const board = await boardFor(businessSlug)
      assert(board && board.active.length === 1)
      const ticket = board.active[0]!
      assert.equal(ticket.id, placed.orderId)
      assert.equal(ticket.awaitingPayment, false)
      assert.deepEqual(ticket.items.map(line => line.person).sort(), ['Alex', 'Sam'])

      assert((await advanceOrder(ticket.id, 'CANCELLED')).ok)
      const cancellation = await findCancellation('order_id', ticket.id)
      assert(cancellation && cancellation.payment_state === 'pending')
      await reconcileOrderCancellation(cancellation.id, 0)
      assert.equal((await findCancellation('order_id', ticket.id))?.payment_state, 'refunded')
      for (const viewer of [host, guest]) {
        const mine = await myGroupCheckout(code, viewer)
        assert(mine.ok && mine.data.receipt)
        assert.equal(mine.data.receipt.refundedCents, mine.data.receipt.amountCents)
      }
      for (const [intent, amount] of charges) {
        const refunds = await stripe.refunds.list({ payment_intent: intent })
        assert.equal(refunds.data.length, 1)
        const refund = refunds.data[0]!
        assert(refund.metadata?.tipamiCancellationId && refund.status === 'succeeded' && refund.amount === amount)
        charges.delete(intent)
      }

      // A second basket expires after one confirmation, with no callback and
      // the other diner's unconfirmed card still open in a browser.
      const abandoned = await startGroupOrder(host, { businessSlug, name: 'Sam' })
      assert(abandoned.ok)
      const expired = abandoned.data.code
      for (const [viewer, name] of [[host, 'Sam'], [guest, 'Alex']] as const)
        assert((await putGroupLines(expired, viewer, { name, lines: [{ productId: dish, quantity: 1 }] })).ok)
      const abandonedSplit = await enableGroupSplitPay(expired, host, { fulfilment: 'pickup' })
      assert(abandonedSplit.ok)
      const unused = abandonedSplit.summary.shares.find(s => s.memberName === 'Sam')!
      const paid = abandonedSplit.summary.shares.find(s => s.memberName === 'Alex')!
      const pendingCard = await prepareGroupCard(expired, unused.uuid, host)
      const guestCard = await prepareGroupCard(expired, paid.uuid, guest)
      assert(pendingCard.ok && pendingCard.state === 'ready' && guestCard.ok && guestCard.state === 'ready')
      const captured = await stripe.paymentIntents.confirm(guestCard.intentId, { payment_method: 'pm_card_visa' }, {
        idempotencyKey: stacksIdempotencyKey('tipami.test.group.confirm', paid.uuid),
      })
      assert.equal(captured.status, 'succeeded')
      charges.set(captured.id, paid.amountCents)
      database.connection().query("UPDATE group_orders SET created_at = '2020-01-01' WHERE code = ?").run(expired)
      assert.equal((await runMarketplaceHousekeeping()).expiredGroupOrders, 1)
      assert.deepEqual(await reconcileAbandonedGroupCards(), { cancelled: 1, refunded: 1, unresolved: 0 })
      assert.deepEqual(await reconcileAbandonedGroupCards(), { cancelled: 0, refunded: 0, unresolved: 0 })
      assert.equal((await stripe.paymentIntents.retrieve(pendingCard.intentId)).status, 'canceled')
      const returned = await stripe.refunds.list({ payment_intent: captured.id })
      assert.equal(returned.data.length, 1)
      assert.equal(returned.data[0]?.metadata?.groupShareUuid, paid.uuid)
      assert.equal(returned.data[0]?.amount, paid.amountCents)
      assert.equal(returned.data[0]?.status, 'succeeded')
      charges.delete(captured.id)
      const receipt = await myGroupCheckout(expired, guest)
      assert(receipt.ok && receipt.data.receipt?.refundedCents === paid.amountCents)
      assert.equal((await placePaidGroupOrder(expired, host)).ok, false)
      console.log(`Verified one abandoned ${currency} checkout, one unused card cancelled and one captured share returned.`)
    }
    finally {
      // Cleanup on assertion failure only. Never issue another refund for a
      // payment the cancellation worker has already started returning.
      const refunds = await Promise.allSettled([...charges].map(async ([intent, amount]) => {
        const prior = await stripe.refunds.list({ payment_intent: intent })
        if (prior.data.length) {
          assert(prior.data.length === 1 && prior.data[0]?.amount === amount && prior.data[0].status === 'succeeded')
          return
        }
        const refund = await stripe.refunds.create({ payment_intent: intent }, {
          idempotencyKey: stacksIdempotencyKey('tipami.test.group.refund', intent),
        })
        assert.equal(refund.amount, amount)
        assert.equal(refund.status, 'succeeded')
      }))
      assert(refunds.every(refund => refund.status === 'fulfilled'), 'Check sandbox refunds for both test charges')
    }
    console.log(`Verified one kitchen ticket and refunded two ${currency} sandbox shares totaling ${totalCents} cents.`)
  }, 90_000)
}
