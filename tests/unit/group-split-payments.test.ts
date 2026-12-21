import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { enableGroupSplitPay, markGroupSharePaid } from '../../app/Actions/Order/group-split'
import { setGroupStatus } from '../../app/Actions/Order/group'
import { factory, refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser, seedCustomer } from '../support/fixtures'

/** Split group payments: fees cannot go negative, member keys stay private, and a paid share cannot be paid twice, unlocked or cancelled. */

const database = refreshDatabase()

describe('paying a group order share by share', () => {
  test('group split blocks negative fees, hides memberKey, and prevents double-pay or re-split after payment', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'split-bistro', { offers_pickup: 1 })
    const [prodId] = database.seed('products', [factory.product({ business_id: businessId, name: 'Pasta', price: 1500 })])
    const hostUserId = await seedUser('alice-split@tipami.test', 'Alice')
    const hostCustId = await seedCustomer('alice-split@tipami.test', hostUserId, 'Alice')

    const group = await db.insertInto('group_orders').values({
      uuid: crypto.randomUUID(), code: 'splitbistro0012345678901', host_name: 'Alice', status: 'open', business_id: businessId, customer_id: Number(hostCustId),
    } as never).returning('id').executeTakeFirstOrThrow()

    await db.insertInto('group_order_lines').values([
      { uuid: crypto.randomUUID(), group_order_id: Number(group.id), member_key: 'secret-key-alice', member_name: 'Alice', product_id: Number(prodId), quantity: 1, modifier_ids: '[]' },
      { uuid: crypto.randomUUID(), group_order_id: Number(group.id), member_key: 'secret-key-bob', member_name: 'Bob', product_id: Number(prodId), quantity: 1, modifier_ids: '[]' },
    ] as never).execute()

    const host = { visitorToken: null, userId: Number(hostUserId) }

    const bad = await enableGroupSplitPay('splitbistro0012345678901', host, { deliveryFeeCents: -500 })
    expect(bad.ok).toBe(false)

    const ok = await enableGroupSplitPay('splitbistro0012345678901', host, { fulfilment: 'pickup', storeTipCents: 500 })
    expect(ok.ok).toBe(true)
    if (!ok.ok)
      throw new Error(ok.reason)
    expect(ok.summary.shares.length).toBe(2)
    expect('memberKey' in (ok.summary.shares[0] as unknown as Record<string, unknown>)).toBe(false)

    const firstShare = ok.summary.shares[0]!
    const confirm = () => markGroupSharePaid('splitbistro0012345678901', firstShare.uuid, 'pi_first', host, async id => ({
      id, livemode: false, status: 'succeeded', amount: firstShare.amountCents, amountReceived: firstShare.amountCents,
      currency: firstShare.currency, metadata: { groupOrderId: String(group.id), groupShareUuid: firstShare.uuid },
    }))
    const paid1 = await confirm()
    expect(paid1.ok).toBe(true)
    const paid2 = await confirm()
    expect(paid2.ok).toBe(false)

    const resplit = await enableGroupSplitPay('splitbistro0012345678901', host, { fulfilment: 'pickup' })
    expect(resplit.ok).toBe(false)
  })

  test('markGroupSharePaid verifies Stripe PaymentIntent and blocks unlocking/cancelling after payment', async () => {
    const bizId = seedMarketAndBusiness(database, 'split-r2', { offers_pickup: 1 }).businessId
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, name: 'Bowl', price: 1400 })])
    const hostUser = await seedUser('split-host@tipami.test', 'Host')
    const hostCustomer = await seedCustomer('split-host@tipami.test', hostUser, 'Host')
    const [groupId] = database.seed('group_orders', [{
      uuid: crypto.randomUUID(),
      code: 'splitr2code1234567890123',
      business_id: bizId,
      customer_id: hostCustomer,
      host_name: 'Host',
      status: 'open',
      payment_mode: 'host',
    }])
    database.seed('group_order_lines', [{
      uuid: crypto.randomUUID(),
      group_order_id: groupId,
      member_key: `c${hostCustomer}`,
      member_name: 'Host',
      product_id: prodId,
      quantity: 1,
      modifier_ids: '[]',
      notes: '',
    }])

    const split = await enableGroupSplitPay('splitr2code1234567890123', { visitorToken: null, userId: hostUser })
    expect(split.ok).toBe(true)
    if (!split.ok)
      return

    const share = split.summary.shares[0]!
    const unpaid = await markGroupSharePaid(
      'splitr2code1234567890123',
      share.uuid,
      'pi_unpaid_1',
      { visitorToken: null, userId: hostUser },
      async id => ({ id, livemode: false, status: 'requires_payment_method', amount: share.amountCents, amountReceived: 0, currency: 'usd' }),
    )
    expect(unpaid).toMatchObject({ ok: false, status: 422 })

    const metadata = { groupShareUuid: share.uuid, groupOrderId: String(groupId) }
    const intent = { livemode: false, status: 'succeeded', amount: share.amountCents, amountReceived: share.amountCents, currency: 'usd', metadata }
    const actor = { visitorToken: null, userId: hostUser }
    const code = 'splitr2code1234567890123'
    for (const patch of [
      { livemode: true }, { currency: 'eur' }, { amountReceived: share.amountCents - 1 },
      { amountReceived: share.amountCents + 1 }, { amount: share.amountCents + 1 },
      { metadata: {} }, { metadata: { ...metadata, groupShareUuid: 'another-share' } },
      { metadata: { ...metadata, groupOrderId: 'another-group' } },
    ]) {
      expect(await markGroupSharePaid(code, share.uuid, 'pi_wrong', actor, async id => ({ ...intent, ...patch, id })))
        .toMatchObject({ ok: false, status: 422 })
    }
    const paid = await markGroupSharePaid(code, share.uuid, 'pi_paid_1', actor, async id => ({ ...intent, id }))
    expect(paid.ok).toBe(true)

    const unlockAfterPaid = await setGroupStatus('splitr2code1234567890123', { visitorToken: null, userId: hostUser }, 'open')
    expect(unlockAfterPaid).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, actor, 'cancelled')).toMatchObject({ ok: false, status: 409 })
  })
})
