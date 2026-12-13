import { strict as assert } from 'node:assert'
import { test } from 'bun:test'
import { putGroupLines, startGroupOrder } from '../../app/Actions/Order/group'
import { enableGroupSplitPay, groupSplitSummary, markGroupSharePaid } from '../../app/Actions/Order/group-split'
import { previewOrder } from '../../app/Actions/Order/place'
import { connectCheckoutMethods } from '../../app/Actions/Payment/checkout'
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
    const row = database.connection().query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }

    const keys = sandboxKeys()
    assert(!('reason' in keys) && keys.secret === process.env.STRIPE_SECRET_KEY && process.env.TIPAMI_GROUP_SANDBOX === '1',
      'Group share verification requires explicit sandbox mode and a Stripe test key pair')
    const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
    const charges = new Map<string, number>()
    try {
      for (const share of shares) {
        const intent = await stripe.paymentIntents.create({
          amount: share.amountCents, currency, confirm: true, ...connectCheckoutMethods(currency, false),
          payment_method: share.memberName === 'Sam' ? 'pm_card_visa' : 'pm_card_mastercard',
          metadata: { groupOrderId: String(row.id), groupShareUuid: share.uuid },
        }, { idempotencyKey: stacksIdempotencyKey('tipami.test.group.share', share.uuid) })
        assert.equal(intent.livemode, false)
        assert.equal(intent.status, 'succeeded')
        charges.set(intent.id, share.amountCents)
        const viewer = share.memberName === 'Sam' ? host : guest
        const result = await markGroupSharePaid(code, share.uuid, intent.id, viewer)
        assert(result.ok)
        assert.equal(result.summary.remainingCents, totalCents - [...charges.values()].reduce((sum, cents) => sum + cents, 0))
      }
      assert.equal(charges.size, 2)
      assert.equal((await groupSplitSummary(code))?.allPaid, true)
    }
    finally {
      const refunds = await Promise.allSettled([...charges].map(async ([intent, amount]) => {
        const refund = await stripe.refunds.create({ payment_intent: intent }, {
          idempotencyKey: stacksIdempotencyKey('tipami.test.group.refund', intent),
        })
        assert.equal(refund.amount, amount)
        assert.equal(refund.status, 'succeeded')
      }))
      assert(refunds.every(refund => refund.status === 'fulfilled'), 'Check sandbox refunds for both test charges')
    }
    console.log(`Verified and refunded two ${currency} sandbox shares totaling ${totalCents} cents.`)
  }, 90_000)
}
