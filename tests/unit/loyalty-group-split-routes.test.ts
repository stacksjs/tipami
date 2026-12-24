import { reserveOrderWalletCredit } from '../../app/Actions/Loyalty/wallet-credit'
import { describe, expect, test } from 'bun:test'
import { buyerLoyaltyOverview, configureLoyaltyProgram, getOrCreateReferralCode, redeemLoyaltyCard, redeemReferralCode, referralOverview, walletCreditBalance } from '../../app/Actions/Loyalty/rewards'
import { reconcileRefundedRewards } from '../../app/Actions/Loyalty/refunded-rewards'
import { recordLoyaltyStamp } from '../../app/Actions/Loyalty/stamps'
import { statementFor } from '../../app/Actions/Money/statements'
import { putGroupLines, startGroupOrder } from '../../app/Actions/Order/group'
import { enableGroupSplitPay, groupSplitSummary, markGroupSharePaid, myGroupCheckout } from '../../app/Actions/Order/group-split'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { findCancellation } from '../../app/Actions/Order/cancel'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { placePaidGroupOrder, previewOrder } from '../../app/Actions/Order/place'
import { customerForBuyer, customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

describe('split-pay group delivery', () => {
  test('allocates food, fees, tax, and tip proportionally to the exact cent and tracks per-member payment', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'lunch-market', default_tax_rate: 9.5 })])
    const [bizId] = database.seed('businesses', [factory.business({
      slug: 'office-lunch',
      name: 'Office Lunch Deli',
      is_partner: 1,
      offers_delivery: 1,
      market_id: marketId,
    })])
    const [catId] = database.seed('categories', [{ uuid: crypto.randomUUID(), business_id: bizId, name: 'Sandwiches', slug: 'sandwiches', display_order: 1 }])
    const [p1, p2] = database.seed('products', [
      factory.product({ business_id: bizId, category_id: catId, name: 'Turkey Club', price: 1500 }),
      factory.product({ business_id: bizId, category_id: catId, name: 'Veggie Wrap', price: 1200 }),
    ])

    const host = { visitorToken: 'grouphosttoken123456', userId: null }
    const guest = { visitorToken: 'groupguesttoken12345', userId: null }

    const started = await startGroupOrder(host, { businessSlug: 'office-lunch', name: 'Sam' })
    expect(started.ok).toBe(true)
    if (!started.ok)
      return

    const code = started.data.code
    await putGroupLines(code, host, { name: 'Sam', lines: [{ productId: p1!, quantity: 1 }] })
    await putGroupLines(code, guest, { name: 'Alex', lines: [{ productId: p2!, quantity: 1 }] })

    const customerId = await customerForVisitor(host.visitorToken)
    const [deliveryAddressId] = database.seed('addresses', [{
      customer_id: customerId, line: '10 Near Avenue', city: 'Santa Monica', postal_code: '90401',
      latitude: 34.0245, longitude: -118.4912, verified_market: 'lunch-market',
    }])
    const options = {
      fulfilment: 'delivery' as const, deliveryAddressId, tipCents: 501, deliveryInstructions: 'Private door',
      pins: { entrance: { latitude: 34.0245, longitude: -118.4912, extra: 'discard' } },
    }
    const quote = await previewOrder({ ...options, ...host, groupCode: code, businessSlug: 'office-lunch', lines: [] })
    if (!quote.ok)
      throw new Error(quote.reason)
    const split = await enableGroupSplitPay(code, host, options)
    if (!split.ok)
      throw new Error(split.reason)
    const { shares } = split.summary
    expect(shares).toHaveLength(2)
    expect(shares.map(share => share.subtotalCents)).toEqual([1500, 1200])
    expect(shares.reduce((s, sh) => s + sh.taxShareCents, 0)).toBe(quote.pricing.taxCents)
    expect(shares.reduce((s, sh) => s + sh.feeShareCents, 0)).toBe(quote.pricing.deliveryFeeCents + quote.pricing.serviceFeeCents)
    expect(shares.map(share => share.tipShareCents)).toEqual([278, 223])
    expect(split.summary.totalCents).toBe(quote.pricing.totalCents)
    expect(split.summary.allPaid).toBe(false)
    const group = database.connection().query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }
    const verify = (share: typeof shares[number]) => async (id: string) => ({
      id, livemode: false, amount: share.amountCents, amountReceived: share.amountCents, currency: share.currency,
      status: 'succeeded', metadata: { groupShareUuid: share.uuid, groupOrderId: String(group.id) },
    })
    const pay1 = await markGroupSharePaid(code, shares[0]!.uuid, 'pi_share_1', host, verify(shares[0]!))
    expect(pay1.ok).toBe(true)
    if (pay1.ok)
      expect(pay1.summary.allPaid).toBe(false)

    expect(await markGroupSharePaid(code, shares[1]!.uuid, 'pi_share_1', guest, verify(shares[1]!))).toMatchObject({ ok: false, status: 409 })
    const pay2 = await markGroupSharePaid(code, shares[1]!.uuid, 'pi_share_2', guest, verify(shares[1]!))
    expect(pay2.ok).toBe(true)
    if (pay2.ok) {
      expect(pay2.summary.allPaid).toBe(true)
      expect(pay2.summary.remainingCents).toBe(0)
    }

    const hostView = await myGroupCheckout(code, host)
    const guestView = await myGroupCheckout(code, guest)
    if (!hostView.ok || !guestView.ok)
      throw new Error('Both diners must have a receipt')
    expect(hostView.data.checkout).toMatchObject({
      address: { line: '10 Near Avenue' }, deliveryInstructions: 'Private door',
      pins: { entrance: { latitude: 34.0245, longitude: -118.4912 } },
    })
    expect(JSON.stringify(hostView.data)).not.toContain('discard')
    expect(hostView.data.receipt?.reference).toBe(shares[0]!.uuid)
    expect(guestView.data.receipt?.reference).toBe(shares[1]!.uuid)
    expect(guestView.data.receipt!.amountCents + hostView.data.receipt!.amountCents).toBe(split.summary.totalCents)
    for (const secret of ['pi_share_', '10 Near Avenue', 'Private door', 'Turkey Club', 'memberKey'])
      expect(JSON.stringify(guestView.data)).not.toContain(secret)
    const loaded = await groupSplitSummary(code)
    expect(loaded?.allPaid).toBe(true)

    const confirm = (id: string) => verify(shares[id === 'pi_share_1' ? 0 : 1]!)(id)
    const rename = database.connection().query('UPDATE addresses SET line = ? WHERE id = ?')
    rename.run('Different door', deliveryAddressId!)
    expect((await placePaidGroupOrder(code, host, confirm)).ok).toBe(false)
    rename.run('10 Near Avenue', deliveryAddressId!)
    const placed = await placePaidGroupOrder(code, host, confirm)
    if (!placed.ok)
      throw new Error(placed.reason)
    const order = database.connection().query('SELECT delivery_instructions, delivery_address, tip_amount FROM orders WHERE id = ?').get(placed.orderId)
    expect(order).toMatchObject({ delivery_instructions: 'Private door', delivery_address: '10 Near Avenue, Santa Monica, 90401', tip_amount: 501 })
    expect((await advanceOrder(placed.orderId, 'CANCELLED')).ok).toBe(true)
    const cancellation = await findCancellation('order_id', placed.orderId)
    expect(cancellation?.payment_state).toBe('pending')
    // A lost link on one card blocks the whole batch before contacting Stripe.
    database.connection().query("UPDATE payments SET reference_number = '' WHERE transaction_id = 'pi_share_2'").run()
    let called = false
    await reconcileOrderCancellation(cancellation!.id, 0, async () => {
      called = true
      return null
    })
    expect(called).toBe(false)
    expect((await findCancellation('order_id', placed.orderId))?.payment_state).toBe('review')
  })
})

describe('loyalty punch cards, store credits, Co-op Membership Pass, referrals, and bundles', () => {
  test('earns punch card stamps, redeems into store credits, and applies credit to an order', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [bizId] = database.seed('businesses', [factory.business({ slug: 'brew-house', name: 'Brew House', is_partner: 1, market_id: marketId })])
    const visitor = 'loyaltyvisitor123456'
    const customerId = await customerForVisitor(visitor, 'Regular')

    const configured = await configureLoyaltyProgram('brew-house', {
      targetStamps: 3,
      rewardCents: 600,
      minOrderCents: 1000,
    })
    expect(configured.ok).toBe(true)

    const [smallId, firstId, secondId, thirdId] = database.seed('orders', [500, 1500, 1500, 1500].map(subtotal => ({
      uuid: crypto.randomUUID(), business_id: bizId, customer_id: customerId, order_type: 'PICKUP', status: 'DELIVERED',
      currency: 'usd', subtotal_cents: subtotal, total_amount: subtotal,
    })))
    // Order below minimum earns no stamp
    const tooSmall = await recordLoyaltyStamp(smallId!)
    expect(tooSmall.awarded).toBe(false)

    await recordLoyaltyStamp(firstId!)
    await recordLoyaltyStamp(secondId!)
    // The same delivery reported twice is one stamp.
    expect(await recordLoyaltyStamp(secondId!)).toMatchObject({ awarded: false })
    const third = await recordLoyaltyStamp(thirdId!)
    expect(third).toMatchObject({ awarded: true, stamps: 3, readyToRedeem: true })

    const shopper = { visitorToken: visitor, userId: null }
    const [readyCard] = (await buyerLoyaltyOverview(shopper)).cards
    expect(readyCard?.cardUuid).toBeTruthy()
    // With a minimum order the reward comes off at checkout, where the order can be measured.
    expect(await redeemLoyaltyCard('brew-house', shopper)).toMatchObject({ ok: false, status: 409 })
    expect(readyCard).toMatchObject({ readyToRedeem: false, redeemAtCheckout: true })
    await configureLoyaltyProgram('brew-house', { targetStamps: 3, rewardCents: 600, minOrderCents: 0 })
    const redeemed = await redeemLoyaltyCard('brew-house', shopper)
    expect(redeemed.ok).toBe(true)
    if (!redeemed.ok)
      return

    expect(redeemed.creditCents).toBe(600)
    // The restaurant's promise is the restaurant's cost. The platform holds it until it is spent.
    expect(await statementFor('business', bizId!, 'usd')).toMatchObject({ balanceCents: -600 })
    expect(await statementFor('platform', 0, 'usd')).toMatchObject({ balanceCents: 600 })
    expect(redeemed.remainingStamps).toBe(0)
    expect((await buyerLoyaltyOverview(shopper)).cards[0]).toMatchObject({ cardUuid: readyCard!.cardUuid, stamps: 0 })

    const balance = await walletCreditBalance([customerId!], 'usd', bizId!)
    expect(balance).toBe(600)

    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), customer_id: customerId, business_id: bizId,
      order_type: 'PICKUP', status: 'PENDING', total_amount: 1000, currency: 'USD',
    }])
    expect(await reserveOrderWalletCredit(orderId!, { visitorToken: visitor, userId: null }, 450)).toBe(450)
    expect(await walletCreditBalance([customerId!], 'usd', bizId!)).toBe(150)
  })

  /** A signed-in buyer, verified unless told otherwise, with their account's customer row. */
  async function account(name: string, verified = true) {
    const [userId] = database.seed('users', [{
      uuid: crypto.randomUUID(), name, email: `${name}@tipami.test`, password: 'unused',
      email_verified_at: verified ? '2026-12-01 10:00:00' : null,
    }])
    const buyer = { visitorToken: `${name}browser1234567890`, userId: userId! }
    const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId)
    return { buyer, userId: userId!, customerId: customerId! }
  }

  /** A delivered order, paid for unless told otherwise. */
  function delivered(customerId: number, subtotal = 2500, extra: { paid?: boolean, address?: string, fingerprint?: string, status?: string } = {}): number {
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), customer_id: customerId, order_type: 'DELIVERY', status: extra.status ?? 'DELIVERED', currency: 'usd',
      subtotal_cents: subtotal, total_amount: subtotal, delivery_address: extra.address ?? `${crypto.randomUUID()} Lane`,
    }])
    if (extra.paid !== false) {
      database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: orderId, customer_id: customerId, amount: subtotal, currency: 'usd',
        transaction_id: `pi_${crypto.randomUUID().slice(0, 8)}`, payment_provider: 'stripe', method: 'creditCard', status: 'succeeded',
        payment_fingerprint: extra.fingerprint ?? null }])
    }
    return orderId!
  }

  test('gives referral codes only to verified accounts, one per currency, without writing on a read', async () => {
    const guest = { visitorToken: 'marketreferrer12345', userId: null }
    await customerForVisitor(guest.visitorToken)
    expect(await getOrCreateReferralCode(guest, 'usd')).toMatchObject({ ok: false, status: 403 })
    expect(await referralOverview(guest)).toMatchObject({ signedIn: false, verified: false })
    const unverified = await account('unverifiedreferrer', false)
    expect(await referralOverview(unverified.buyer)).toMatchObject({ signedIn: true, verified: false })
    expect(await getOrCreateReferralCode(unverified.buyer, 'usd')).toMatchObject({ ok: false, status: 403, code: 'email_unverified' })

    const { buyer } = await account('verifiedreferrer')
    expect((await referralOverview(buyer)).offers.map(offer => offer.code)).toEqual([null, null])
    expect(database.connection().query('SELECT count(*) AS count FROM order_referrals').get()).toEqual({ count: 0 })

    const [usd, retry, eur] = await Promise.all([
      getOrCreateReferralCode(buyer, 'usd'),
      getOrCreateReferralCode(buyer, 'USD'),
      getOrCreateReferralCode(buyer, 'eur'),
    ])
    expect(retry).toEqual(usd)
    expect(eur).toMatchObject({ ok: true, currency: 'eur' })
    expect((await referralOverview(buyer)).offers).toEqual([
      { currency: 'usd', code: usd.ok ? usd.code : null, rewardCents: 1000, walletBalanceCents: 0 },
      { currency: 'eur', code: eur.ok ? eur.code : null, rewardCents: 1000, walletBalanceCents: 0 },
    ])
    expect(database.connection().query('SELECT count(*) AS count FROM order_referrals').get()).toEqual({ count: 2 })
  })

  test('issues referral credit once, for a new verified friend\'s first paid and delivered order', async () => {
    const referrer = await account('referrer')
    const other = await account('otherreferrer')
    const friend = await account('friend')
    const issued = await getOrCreateReferralCode(referrer.buyer, 'usd')
    const secondCode = await getOrCreateReferralCode(other.buyer, 'usd')
    if (!issued.ok || !secondCode.ok)
      throw new Error('The two referrers need valid codes.')

    const ownId = delivered(referrer.customerId)
    const unpaidId = delivered(friend.customerId, 2500, { paid: false })
    expect(await redeemReferralCode(issued.code, referrer.buyer, ownId)).toMatchObject({ ok: false, status: 409 })
    expect(await redeemReferralCode(issued.code, friend.buyer, unpaidId)).toMatchObject({ ok: false, status: 422 })
    database.connection().query('DELETE FROM orders WHERE id = ?').run(unpaidId)

    const pendingId = delivered(friend.customerId, 2500, { status: 'PENDING' })
    const qualifyingId = delivered(friend.customerId)
    const laterId = delivered(friend.customerId)
    expect((await referralOverview(friend.buyer)).eligibleOrder).toMatchObject({ id: qualifyingId, currency: 'usd' })
    expect(await redeemReferralCode(issued.code, other.buyer, qualifyingId)).toMatchObject({ ok: false, status: 404 })
    expect(await redeemReferralCode(issued.code, friend.buyer, pendingId)).toMatchObject({ ok: false, status: 422 })
    expect(await redeemReferralCode(issued.code, friend.buyer, laterId)).toMatchObject({ ok: false, status: 409 })

    // A friend who has not verified their email address earns nothing yet.
    database.connection().query('UPDATE users SET email_verified_at = NULL WHERE id = ?').run(friend.userId)
    expect(await redeemReferralCode(issued.code, friend.buyer, qualifyingId)).toMatchObject({ ok: false, status: 403 })
    expect((await referralOverview(friend.buyer)).eligibleOrder).toBeNull()
    database.connection().query(`UPDATE users SET email_verified_at = '2026-12-01 10:00:00' WHERE id = ?`).run(friend.userId)

    const attempts = await Promise.all([
      redeemReferralCode(issued.code, friend.buyer, qualifyingId),
      redeemReferralCode(issued.code, friend.buyer, qualifyingId),
    ])
    expect(attempts.filter(result => result.ok)).toEqual([{ ok: true, rewardCents: 1000 }])
    expect(attempts.filter(result => !result.ok)).toMatchObject([{ ok: false, status: 409 }])
    expect(await redeemReferralCode(secondCode.code, friend.buyer, qualifyingId)).toMatchObject({ ok: false, status: 409 })

    expect(await referralOverview(friend.buyer)).toMatchObject({ eligibleOrder: null, rewarded: true })
    expect((await buyerLoyaltyOverview(referrer.buyer, 'usd')).walletBalanceCents).toBe(1000)
    expect((await buyerLoyaltyOverview(friend.buyer, 'usd')).walletBalanceCents).toBe(1000)
    expect(database.connection().query('SELECT order_id FROM store_credits ORDER BY id').all()).toEqual([
      { order_id: qualifyingId }, { order_id: qualifyingId },
    ])

    // Refunded in full, that order was not a first paid order after all.
    const [refund] = database.seed('order_issues', [{
      uuid: crypto.randomUUID(), order_id: qualifyingId, customer_id: friend.customerId, category: 'missing_item', affected_items_json: '[]',
      description: '', requested_cents: 2500, approved_cents: 2500, tax_refund_cents: 0, fee_refund_cents: 0,
      fault_party: 'merchant', resolution_type: 'refund', risk_score: 0, status: 'refunded',
    }])
    const balances = async () => [
      (await buyerLoyaltyOverview(referrer.buyer, 'usd')).walletBalanceCents,
      (await buyerLoyaltyOverview(friend.buyer, 'usd')).walletBalanceCents,
    ]
    await reconcileRefundedRewards(qualifyingId)
    await reconcileRefundedRewards(qualifyingId)
    expect(await balances()).toEqual([0, 0])
    expect(await redeemReferralCode(secondCode.code, friend.buyer, qualifyingId)).toMatchObject({ ok: false })

    // The bank turned the refund down, so the reward stands.
    database.connection().query(`UPDATE order_issues SET status = 'refund_failed' WHERE id = ?`).run(refund!)
    await reconcileRefundedRewards(qualifyingId)
    expect(await balances()).toEqual([1000, 1000])
  })

  test('refuses a referral between two accounts that share a card or a delivery address', async () => {
    for (const shared of ['card', 'address'] as const) {
      const referrer = await account(`household${shared}referrer`)
      const friend = await account(`household${shared}friend`)
      const issued = await getOrCreateReferralCode(referrer.buyer, 'usd')
      if (!issued.ok)
        throw new Error('The referrer needs a code.')
      const link = shared === 'card' ? { fingerprint: `card_${shared}_household` } : { address: `1 ${shared} household way` }
      delivered(referrer.customerId, 1500, link)
      const friendOrder = delivered(friend.customerId, 2500, link)

      expect(await redeemReferralCode(issued.code, friend.buyer, friendOrder)).toMatchObject({ ok: false, status: 409 })
    }
    expect(database.connection().query('SELECT count(*) AS count FROM store_credits').get()).toEqual({ count: 0 })
  })
})
