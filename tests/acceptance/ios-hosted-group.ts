import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { GroupBill, GroupSplitSummary } from '../../app/Actions/Order/group-split'
import { strict as assert } from 'node:assert'
import { launch, waitFor } from '@stacksjs/testing/browser'
import { slug } from './android-checkout'
import { createGroupOrderVisitor, guestTotal } from './group-order-fixture'
import { fillCard } from './stripe-elements'

/** The guest owns the simulator. Only the host client knows the group checkout. */
export async function hostedGroup(origin: string, slot: string, note: string, fillGuest: SimulatorStep[]) {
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
  let initial = ''
  let replacement = ''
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
  const pay: SimulatorStep[] = [
    { command: 'scrollto', text: 'native-share-pay' },
    { command: 'tapid', text: 'native-share-pay' },
    { command: 'systemexpect', text: 'tipami.org', seconds: 25 },
    { command: 'systemtap', text: 'Continue' },
    { command: 'expect', text: 'Stripe test mode', seconds: 40 },
    { command: 'expect', text: 'Card number', seconds: 40 },
  ]
  const steps: SimulatorStep[] = [
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
    { command: 'openurl', url: `tipami://places/${slug}?group=${code}` },
    { command: 'expectexact', text: 'Join the group order', seconds: 40 },
    { command: 'typeid', id: 'native-group-name', text: guest },
    { command: 'return' },
    { command: 'tapid', text: 'native-group-submit' },
    { command: 'scrollto', text: 'Adding as ' + guest },
    { command: 'scrollto', text: 'native-menu-item-action-' + productId },
    { command: 'tapid', text: 'native-menu-item-action-' + productId },
    { command: 'tapid', text: 'native-dish-add-cta' },
    { command: 'exec', name: 'lock-group' },
    { command: 'expectid', text: 'native-share-total', seconds: 35 },
    { command: 'labelid', id: 'native-share-total', text: guestTotal },
    ...pay,
    { command: 'tapid', text: 'Close' },
    { command: 'expectid', text: 'native-share-cancel', seconds: 35 },
    { command: 'scrollto', text: 'native-share-cancel' },
    { command: 'tapid', text: 'native-share-cancel' },
    { command: 'exec', name: 'verify-canceled-share' },
    { command: 'terminate' },
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
    { command: 'openurl', url: 'tipami://places/' + slug },
    { command: 'expectid', text: 'native-share-total', seconds: 35 },
    { command: 'labelid', id: 'native-share-total', text: guestTotal },
    ...pay,
    ...fillGuest,
    { command: 'expectid', text: 'native-share-receipt', seconds: 75 },
    { command: 'exec', name: 'verify-guest-receipt' },
    { command: 'exec', name: 'pay-web-host' },
    { command: 'exec', name: 'place-group' },
    { command: 'absentid', text: 'native-share-track' },
  ]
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
        initial = share.uuid
        break
      }
      case 'verify-canceled-share': {
        await waitFor(async () => {
          const s = (await summary()).shares.find(item => item.memberName === guest)
          if (!s || s.uuid === initial || s.status !== 'pending')
            return false
          replacement = s.uuid
          return true
        }, 20_000, { label: 'Retire the canceled payment' })
        break
      }
      case 'verify-guest-receipt': {
        const saved = await summary()
        assert.equal(saved.paidCents, 859)
        assert(saved.shares.some(s => s.uuid === replacement && s.status === 'paid'))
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
          await fillCard(browser, 'a.storefront-cta[href^="tipami://payment-return"]')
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
  return { steps, verify, refunded }
}
