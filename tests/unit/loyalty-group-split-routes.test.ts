import { reserveOrderWalletCredit } from '../../app/Actions/Loyalty/wallet-credit'
import { describe, expect, test } from 'bun:test'
import { activateMembershipPass, activeMembershipBenefits, buyerLoyaltyOverview, cancelMembershipPass, configureLoyaltyProgram, getOrCreateReferralCode, linkBundleAddOnOrder, recordLoyaltyStamp, redeemLoyaltyCard, redeemReferralCode, referralOverview, walletCreditBalance } from '../../app/Actions/Loyalty/rewards'
import { putGroupLines, startGroupOrder } from '../../app/Actions/Order/group'
import { enableGroupSplitPay, groupSplitSummary, markGroupSharePaid, myGroupCheckout } from '../../app/Actions/Order/group-split'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { findCancellation } from '../../app/Actions/Order/cancel'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { placePaidGroupOrder, previewOrder } from '../../app/Actions/Order/place'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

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

    // Order below minimum earns no stamp
    const tooSmall = await recordLoyaltyStamp(bizId!, customerId!, 500)
    expect(tooSmall.awarded).toBe(false)

    await recordLoyaltyStamp(bizId!, customerId!, 1500)
    await recordLoyaltyStamp(bizId!, customerId!, 1500)
    const third = await recordLoyaltyStamp(bizId!, customerId!, 1500)
    expect(third.readyToRedeem).toBe(true)

    const redeemed = await redeemLoyaltyCard('brew-house', { visitorToken: visitor, userId: null })
    expect(redeemed.ok).toBe(true)
    if (!redeemed.ok)
      return

    expect(redeemed.creditCents).toBe(600)
    expect(redeemed.remainingStamps).toBe(0)

    const balance = await walletCreditBalance([customerId!], 'usd', bizId!)
    expect(balance).toBe(600)

    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), customer_id: customerId, business_id: bizId,
      order_type: 'PICKUP', status: 'PENDING', total_amount: 1000, currency: 'USD',
    }])
    expect(await reserveOrderWalletCredit(orderId!, { visitorToken: visitor, userId: null }, 450)).toBe(450)
    expect(await walletCreditBalance([customerId!], 'usd', bizId!)).toBe(150)
  })

  test('activates Local Co-op Membership Pass to waive platform fees without touching merchant share', async () => {
    const [userId] = database.seed('users', [{
      uuid: crypto.randomUUID(),
      name: 'Co-op Member',
      email: 'coop@demo.tipami.invalid',
      password: 'hash',
    }])

    const activated = await activateMembershipPass(userId!, 'usd')
    expect(activated.ok).toBe(true)
    expect(activated.pass.monthlyCents).toBe(799)

    const benefits = await activeMembershipBenefits(userId!, { serviceFeeCents: 199, priorityFeeCents: 299 })
    expect(benefits.active).toBe(true)
    expect(benefits.totalSavedCents).toBe(498)

    await cancelMembershipPass(userId!)
    const afterCancel = await activeMembershipBenefits(userId!, { serviceFeeCents: 199, priorityFeeCents: 299 })
    expect(afterCancel.active).toBe(false)
  })

  test('keeps an active demo pass on retry and allows a new period after expiry', async () => {
    const [userId] = database.seed('users', [{
      uuid: crypto.randomUUID(),
      name: 'Co-op Member',
      email: 'coop-retry@demo.tipami.invalid',
      password: 'hash',
    }])
    const buyer = { visitorToken: 'coopretryvisitortoken', userId: userId! }
    const first = await activateMembershipPass(userId!, 'usd')
    const retry = await activateMembershipPass(userId!, 'eur')
    expect(retry.pass).toEqual(first.pass)
    expect((await buyerLoyaltyOverview(buyer, 'eur')).membership).toEqual(first.pass)

    database.connection().query('UPDATE membership_passes SET current_period_end = ? WHERE user_id = ?')
      .run('2020-01-01T00:00:00.000Z', userId!)
    expect((await buyerLoyaltyOverview(buyer, 'eur')).membership).toBeNull()

    const restarted = await activateMembershipPass(userId!, 'eur')
    expect(restarted.pass.currency).toBe('eur')
    expect((await buyerLoyaltyOverview(buyer, 'eur')).membership).toEqual(restarted.pass)
  })

  test('reads referral balances without writing and issues a separate code per currency', async () => {
    const buyer = { visitorToken: 'marketreferrer12345', userId: null }
    await customerForVisitor(buyer.visitorToken)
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

  test('issues referral credit once for the buyer’s first completed qualifying order', async () => {
    const referrer = { visitorToken: 'referrervisitor12345', userId: null }
    const friend = { visitorToken: 'friendvisitor1234567', userId: null }
    const other = { visitorToken: 'othervisitor12345678', userId: null }
    const issued = await getOrCreateReferralCode(referrer, 'usd')
    const secondCode = await getOrCreateReferralCode(other, 'usd')
    if (!issued.ok || !secondCode.ok)
      throw new Error('The two referrers need valid codes.')

    const referrerId = await customerForVisitor(referrer.visitorToken)
    const friendId = await customerForVisitor(friend.visitorToken)
    const [ownId, unpaidId, smallId, qualifyingId, laterId] = database.seed('orders', [
      { customer_id: referrerId, status: 'DELIVERED', subtotal_cents: 2500 },
      { customer_id: friendId, status: 'PENDING', subtotal_cents: 2500 },
      { customer_id: friendId, status: 'DELIVERED', subtotal_cents: 1900 },
      { customer_id: friendId, status: 'DELIVERED', subtotal_cents: 2500 },
      { customer_id: friendId, status: 'DELIVERED', subtotal_cents: 2500 },
    ].map(order => ({ uuid: crypto.randomUUID(), order_type: 'PICKUP', currency: 'usd', total_amount: order.subtotal_cents, ...order })))

    expect((await referralOverview(friend)).eligibleOrder).toMatchObject({ id: qualifyingId, currency: 'usd' })
    expect(await redeemReferralCode(issued.code, referrer, ownId!)).toMatchObject({ ok: false, status: 409 })
    expect(await redeemReferralCode(issued.code, other, qualifyingId!)).toMatchObject({ ok: false, status: 404 })
    expect(await redeemReferralCode(issued.code, friend, unpaidId!)).toMatchObject({ ok: false, status: 422 })
    expect(await redeemReferralCode(issued.code, friend, smallId!)).toMatchObject({ ok: false, status: 422 })
    expect(await redeemReferralCode(issued.code, friend, laterId!)).toMatchObject({ ok: false, status: 409 })
    const attempts = await Promise.all([
      redeemReferralCode(issued.code, friend, qualifyingId!),
      redeemReferralCode(issued.code, friend, qualifyingId!),
    ])
    expect(attempts.filter(result => result.ok)).toEqual([{ ok: true, rewardCents: 1000 }])
    expect(attempts.filter(result => !result.ok)).toMatchObject([{ ok: false, status: 409 }])
    expect(await redeemReferralCode(secondCode.code, friend, qualifyingId!)).toMatchObject({ ok: false, status: 409 })

    expect(await referralOverview(friend)).toMatchObject({ eligibleOrder: null, rewarded: true })
    expect((await buyerLoyaltyOverview(referrer, 'usd')).walletBalanceCents).toBe(1000)
    expect((await buyerLoyaltyOverview(friend, 'usd')).walletBalanceCents).toBe(1000)
    expect(database.connection().query('SELECT order_id FROM store_credits ORDER BY id').all()).toEqual([
      { order_id: qualifyingId }, { order_id: qualifyingId },
    ])
  })

  test('links a neighborhood add-on order to a parent delivery and waives the second delivery fee', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [bizId] = database.seed('businesses', [factory.business({ is_partner: 1, offers_delivery: 1, market_id: marketId })])
    const visitor = 'bundlevisitor1234567'
    const customerId = await customerForVisitor(visitor, 'Bundle Buyer')

    const [parentId, addOnId] = database.seed('orders', [
      {
        uuid: crypto.randomUUID(),
        business_id: bizId,
        customer_id: customerId,
        status: 'PROCESSING',
        order_type: 'DELIVERY',
        subtotal_cents: 2400,
        delivery_fee: 400,
        total_amount: 2800,
        currency: 'usd',
        tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
      },
      {
        uuid: crypto.randomUUID(),
        business_id: bizId,
        customer_id: customerId,
        status: 'PENDING',
        order_type: 'DELIVERY',
        subtotal_cents: 900,
        delivery_fee: 400,
        total_amount: 1300,
        currency: 'usd',
        tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
      },
    ])

    const bundled = await linkBundleAddOnOrder(parentId!, addOnId!, { visitorToken: visitor, userId: null })
    expect(bundled.ok).toBe(true)
    if (bundled.ok)
      expect(bundled.waivedDeliveryFeeCents).toBe(400)
  })
})
