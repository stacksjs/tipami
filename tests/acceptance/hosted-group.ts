import type { GroupBill, GroupSplitSummary } from '../../app/Actions/Order/group-split'
import { strict as assert } from 'node:assert'
import { launch, waitFor } from '@stacksjs/testing/browser'
import { slug } from './support/demo-kitchen'
import { createGroupOrderVisitor } from './group-order-fixture'
import { fillCard } from './stripe-elements'

// Stripe's immediate-availability test card funds the separate Connect transfer
// from the diners' own payments. https://docs.stripe.com/testing#available-balance
export const groupFundingCard = '4000000000000077'

type SettlementTicket = { id: number, status: string, awaitingPayment: boolean, awaitingSettlement: boolean }

export async function waitForGroupSettlement(orderId: number, fixtureOrder: () => Promise<SettlementTicket | undefined>) {
  // Report the kitchen gate before cancellation can obscure a settlement timeout.
  // Keep payment details and the kitchen response out of public workflow logs.
  let previous = ''
  await waitFor(async () => {
    const paid = await fixtureOrder()
    const state = paid?.id !== orderId ? 'ticket unavailable'
      : paid.status !== 'PENDING' ? 'ticket no longer pending'
        : paid.awaitingSettlement ? 'awaiting merchant settlement'
          : paid.awaitingPayment === false && paid.awaitingSettlement === false ? 'released' : 'awaiting payment'
    if (state !== previous) {
      console.log(`Split pickup ${orderId} merchant settlement: ${state}.`)
      previous = state
    }
    return state === 'released'
  }, 40_000, { label: 'The split pickup cleared merchant settlement' })
}

/** The guest owns the simulator. Only the host client knows the group checkout. */
export async function createHostedGroup(origin: string, slot: string, note: string) {
  assert.equal(origin, 'https://tipami.org')
  const host = createGroupOrderVisitor(origin)
  const created = await host.send('/api/groups', 'POST', { businessSlug: slug, name: 'Clara' })
  assert.equal(created.status, 201)
  const code = String(created.body.data.code)
  assert.match(code, /^[a-z0-9]{20,40}$/)
  const base = '/api/groups/' + code
  const split = base + '/split'
  const guest = 'Benny'
  const productId = 2
  const added = await host.send(base + '/lines', 'POST', { name: 'Clara', lines: [{ productId, quantity: 2 }] })
  assert.equal(added.status, 200)
  let shareUuid = ''
  const summary = async (): Promise<GroupSplitSummary> => {
    const result = await host.send(split)
    assert(result.ok)
    return result.body.data
  }
  const bill = async (): Promise<GroupBill> => {
    const result = await host.send(split + '/mine')
    assert(result.ok)
    return result.body.data
  }
  async function verify(name: string) {
    switch (name) {
      case 'lock-group': {
        await waitFor(async () => {
          const group = await host.send(base + '?business=' + slug)
          return group.body.data.members.some((m: { name: string, lines: { quantity: number }[] }) => m.name === guest && m.lines[0]?.quantity === 1)
        }, 15_000, { label: 'The installed diner added a portion' })
        const locked = await host.send(split, 'POST', { fulfilment: 'pickup', scheduledFor: slot, notes: note, tipCents: 300, expectedTotalCents: 2577 })
        assert.equal(locked.status, 200)
        const saved = await summary()
        assert.equal(saved.totalCents, 2577)
        assert.equal(saved.shares.length, 2)
        const share = saved.shares.find(s => s.memberName === guest)
        assert(share && share.amountCents === 859 && share.tipShareCents === 100)
        shareUuid = share.uuid
        break
      }
      case 'verify-canceled-share': {
        await waitFor(async () => {
          const s = (await summary()).shares.find(item => item.memberName === guest)
          if (!s || s.uuid === shareUuid || s.status !== 'pending')
            return false
          shareUuid = s.uuid
          return true
        }, 20_000, { label: 'Retire the canceled payment' })
        break
      }
      case 'verify-declined-share': {
        const saved = await summary()
        assert.equal(saved.paidCents, 0)
        assert(saved.shares.some(s => s.uuid === shareUuid && s.status === 'pending'))
        break
      }
      case 'verify-guest-receipt': {
        const saved = await summary()
        assert.equal(saved.paidCents, 859)
        assert(saved.shares.some(s => s.uuid === shareUuid && s.status === 'paid'))
        break
      }
      case 'pay-web-host': {
        const mine = await bill()
        assert(mine.isHost && mine.share?.amountCents === 1718 && mine.includedTaxCents > 0)
        const link = await host.send(split + '/' + mine.share.uuid + '/native', 'POST')
        assert(link.ok && /^\/payment\/native#[\w-]+\.[\w-]{43}$/.test(link.body.data.path))
        const browser = await launch({ shared: false, headless: true, startTimeoutMs: 30_000 })
        try {
          await browser.cdp.send('Page.navigate', { url: origin + link.body.data.path })
          await fillCard(browser, 'a.storefront-cta[href^="tipami://payment-return"]', groupFundingCard)
        }
        finally {
          await browser.close()
        }
        assert((await summary()).allPaid)
        break
      }
      case 'place-group': {
        const placed = await host.send(split + '/place', 'POST')
        assert(placed.ok && placed.body.data.trackingToken)
        const mine = await bill()
        assert(mine.receipt && mine.trackingToken === placed.body.data.trackingToken)
        break
      }
      default: assert.fail('Unknown group checkpoint')
    }
  }
  async function refunded() {
    const mine = await bill()
    assert.equal(mine.receipt?.refundedCents, 1718)
    assert.equal(mine.diners.length, 2)
    assert(mine.diners.every(d => d.status === 'refunded'))
  }
  return { code, guest, productId, get shareUuid() { return shareUuid }, verify, refunded }
}
