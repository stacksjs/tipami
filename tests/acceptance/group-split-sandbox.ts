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
import { destinationIsReady } from '../../app/Actions/Payment/merchant-connect'
import { merchantTransferGroup, orderConnectPayment } from '../../app/Actions/Payment/order-connect'
import { reconcileWalletTransfer } from '../../app/Actions/Payment/wallet-transfer'
import { sandboxKeys } from '../../app/Actions/Payment/sandbox'
import { factory, refreshDatabase } from '../support/database'
import { reconcileSandboxTransfer } from '../support/sandbox-transfer'
import { waitFor } from './support/wait'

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
      slug: businessSlug, is_partner: 1, offers_pickup: 1, market_id: marketId, prep_time_minutes: 25,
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
      // Exercise both exit paths with real Stripe test cards. The scheduled
      // pickup expires at prep time, long before the invitation's day ends.
      const interval = 15 * 60_000
      const slot = (Math.ceil(Date.now() / interval) + 4) * interval
      const scheduled = currency === 'usd'
      if (scheduled) {
        database.seed('business_hours', Array.from({ length: 7 }, (_, day) => ({
          uuid: crypto.randomUUID(), business_id: businessId, day_of_week: day, opens_at: 0, closes_at: 1440, is_closed: 0,
        })))
      }
      const abandonedSplit = await enableGroupSplitPay(expired, host, {
        fulfilment: 'pickup', scheduledFor: scheduled ? new Date(slot).toISOString() : null,
      })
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
      const expiry = scheduled ? slot - 25 * 60_000 : Date.parse(abandoned.data.expiresAt)
      assert.equal((await runMarketplaceHousekeeping(new Date(expiry - 1000))).expiredGroupOrders, 0)
      assert.equal((await runMarketplaceHousekeeping(new Date(expiry + 1000))).expiredGroupOrders, 1)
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

// Exercise the same two onboarded test restaurants as hosted checkout. Only
// their sandbox ownership metadata is copied into the disposable database.
for (const currency of ['usd', 'eur'] as const) {
  test(`settle and reverse one ${currency} Connect transfer for two separate cards`, async () => {
    const keys = sandboxKeys()
    assert(!('reason' in keys) && keys.secret === process.env.STRIPE_SECRET_KEY && process.env.TIPAMI_GROUP_SANDBOX === '1')
    const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
    const country = currency === 'usd' ? 'US' : 'DE'
    const businessSlug = currency === 'usd' ? 'nonna-pia' : 'zur-schwebenden-laterne'
    const accounts = await stripe.accounts.list({ limit: 100 })
    const account = accounts.data.find((candidate) => {
      if (candidate.country !== country || !candidate.payouts_enabled || !candidate.business_profile?.url
        || !candidate.metadata?.tipamiBusiness || !candidate.metadata.tipamiConnect)
        return false
      const site = new URL(candidate.business_profile.url)
      return (site.hostname === 'tipami.org' || site.hostname.endsWith('.tipami.org')) && site.pathname.split('/').includes(businessSlug)
    })
    assert(account?.metadata?.tipamiBusiness && account.metadata.tipamiConnect, 'Missing onboarded Tipami sandbox merchant')
    const [marketId] = database.seed('markets', [factory.market({
      slug: country === 'US' ? 'los-angeles' : 'nordrhein-westfalen',
      currency, country_code: country, tax_mode: country === 'US' ? 'exclusive' : 'inclusive',
      default_tax_rate: country === 'US' ? 9.5 : 19,
    })])
    const [businessId] = database.seed('businesses', [factory.business({
      uuid: account.metadata.tipamiBusiness, slug: businessSlug, market_id: marketId, is_partner: 1, offers_pickup: 1,
    })])
    const [associationId] = database.seed('business_connect_accounts', [{
      uuid: account.metadata.tipamiConnect, business_id: businessId, country, stripe_account_id: account.id,
    }])
    assert(businessId && associationId)
    assert(await destinationIsReady(businessId, associationId, account.id), 'Verify ownership and capabilities before charging')
    const [productId] = database.seed('products', [factory.product({ name: 'Dinner', price: 3200, business_id: businessId })])
    const host = { visitorToken: crypto.randomUUID().replaceAll('-', ''), userId: null }
    const guest = { visitorToken: crypto.randomUUID().replaceAll('-', ''), userId: null }
    const started = await startGroupOrder(host, { businessSlug, name: 'Sam' })
    assert(started.ok)
    const { code } = started.data
    for (const [actor, name, quantity] of [[host, 'Sam', 1], [guest, 'Alex', 2]] as const)
      assert((await putGroupLines(code, actor, { name, lines: [{ productId, quantity }] })).ok)
    const split = await enableGroupSplitPay(code, host, { fulfilment: 'pickup' })
    assert(split.ok && split.summary.shares.length === 2)
    const charges = new Map<string, number>()
    let transferGroup: string | undefined
    try {
      for (const share of split.summary.shares) {
        const actor = share.memberName === 'Sam' ? host : guest
        const card = await prepareGroupCard(code, share.uuid, actor)
        assert(card.ok && card.state === 'ready')
        // Stripe's immediate-availability sandbox cards fund a real test
        // balance. The production transfer worker still checks available funds.
        const intent = await stripe.paymentIntents.confirm(card.intentId, {
          payment_method: actor === host ? 'pm_card_bypassPending' : 'pm_card_bypassPendingInternational',
        }, { idempotencyKey: stacksIdempotencyKey('tipami.test.group.confirm', share.uuid) })
        assert.equal(intent.livemode, false)
        assert.equal(intent.status, 'succeeded')
        charges.set(intent.id, share.amountCents)
        const recovered = await prepareGroupCard(code, share.uuid, actor)
        assert(recovered.ok && recovered.state === 'paid')
      }
      const placed = await placePaidGroupOrder(code, host)
      assert(placed.ok)
      const orderId = placed.orderId
      const plan = await orderConnectPayment(orderId)
      assert(plan?.uuid && plan.stripe_account_id === account.id && 'splitGroupId' in plan)
      transferGroup = merchantTransferGroup(plan)
      // The German ticket includes 1686 cents VAT. Of this, 153 cents
      // are attributable to the 960-cent service fee and 1533 to food.
      assert.equal(plan.merchant_cents, country === 'DE' ? 8067 : 9600)
      assert.equal((await boardFor(businessSlug))?.active[0]?.awaitingSettlement, true)
      // Stripe's sandbox settles a transfer in its own time: ask until it answers for good.
      const result = await waitFor(async () => {
        const answer = await reconcileSandboxTransfer(orderId)
        return answer.state === 'awaiting_balance' || answer.state === 'awaiting_confirmation' ? null : answer
      }, 12_000, { intervalMs: 2000, label: `the ${currency} sandbox transfer settles` })
      assert.equal(result.state, 'settled', result.reason
        ? `Stripe sandbox ${currency} transfer blocked (${result.reason}). Check test funds, pending refunds and reserves before retrying.`
        : undefined)
      assert.equal(await reconcileWalletTransfer(orderId), 'settled')
      assert.equal((await boardFor(businessSlug))?.active[0]?.awaitingPayment, false)
      const transfers = await stripe.transfers.list({ transfer_group: transferGroup, limit: 2 })
      assert.equal(transfers.data.length, 1)
      const transfer = transfers.data[0]!
      assert(transfer.livemode === false && transfer.destination === account.id && transfer.metadata.tipamiConnectOrder === plan.uuid)
      assert((await advanceOrder(orderId, 'CANCELLED')).ok)
      const cancellation = await findCancellation('order_id', orderId)
      assert(cancellation)
      const record = database.connection().query<{ uuid: string }, [number]>('SELECT uuid FROM delivery_cancellations WHERE id = ?').get(cancellation.id)
      assert(record?.uuid)
      let attempt = 0
      await waitFor(async () => {
        await reconcileOrderCancellation(cancellation.id, attempt++)
        return (await findCancellation('order_id', orderId))?.payment_state !== 'pending'
      }, 14_000, { intervalMs: 2000, label: 'the cancellation refund leaves pending' })
      assert.equal((await findCancellation('order_id', orderId))?.payment_state, 'refunded')
      const reversed = await stripe.transfers.retrieve(transfer.id)
      assert(reversed.reversed && reversed.amount_reversed === transfer.amount)
      assert.equal((await stripe.transfers.listReversals(transfer.id)).data.length, 1)
      for (const [id, amount] of charges) {
        const refunds = await stripe.refunds.list({ payment_intent: id })
        assert.equal(refunds.data.length, 1)
        const refund = refunds.data[0]!
        assert(refund.metadata?.tipamiCancellationId === record.uuid && refund.amount === amount && refund.status === 'succeeded')
        charges.delete(id)
      }
      console.log(`Verified ${currency} group transfer of ${plan.merchant_cents} merchant cents, one full reversal and two diner refunds.`)
      transferGroup = undefined
    }
    finally {
      // If an assertion interrupted the journey, return only this run's
      // remaining sandbox funds. Never let cleanup satisfy a test assertion.
      if (transferGroup) {
        const transfers = await stripe.transfers.list({ transfer_group: transferGroup, limit: 2 })
        for (const transfer of transfers.data) {
          if (!transfer.livemode && transfer.destination === account.id && !transfer.reversed)
            await stripe.transfers.createReversal(transfer.id, {}, { idempotencyKey: stacksIdempotencyKey('tipami.test.group.reverse', transfer.id) })
        }
      }
      for (const id of charges.keys()) {
        if (!(await stripe.refunds.list({ payment_intent: id })).data.length)
          await stripe.refunds.create({ payment_intent: id }, { idempotencyKey: stacksIdempotencyKey('tipami.test.group.refund', id) })
      }
    }
  }, 150_000)
}
