import type { GroupBill, GroupSplitSummary } from '../../app/Actions/Order/group-split'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { createNativeApi } from '../../resources/functions/native-api'
import { buyerSchedule, dish, slug } from './support/demo-kitchen'
import { classifyGroupRefreshEndpoint } from './android-group-order-diagnostics'

// One of three equal portions, with a third of the service fee and €3 tip.
export const guestTotal = 'Your share · €8.59'

type GroupMember = { name: string, lines: { productId: number, quantity: number }[] }

export function createGroupOrderVisitor(origin: string) {
  const store = new Map([['tipami.visitor', crypto.randomUUID().replaceAll('-', '')]])
  return createNativeApi({
    secureStorage: { get: key => store.get(key), set: (key, value) => { store.set(key, value) } },
  }, origin)
}

export async function prepareGroupOrderFixture(origin: string) {
  assert(['127.0.0.1', 'localhost'].includes(new URL(origin).hostname), 'Use an isolated local demo for this journey')

  async function start(host: string, guest: string) {
    const api = createGroupOrderVisitor(origin)
    const reply = await api.send('/api/groups', 'POST', { businessSlug: slug, name: host })
    assert.equal(reply.status, 201, 'Create an invitation through Tipami’s group order API')
    const code = String(reply.body?.data?.code)
    assert.match(code, /^[a-z0-9]{20,40}$/)
    return { api, path: `/api/groups/${code}`, link: `places/${slug}?group=${code}`, host, guest }
  }

  const first = await start('Ada', 'Ben')
  const second = await start('Clara', 'Benny')
  const menu = await second.api.send(`/api/businesses/${slug}/menu`)
  assert(menu.ok)
  const item = menu.body?.data?.sections.flatMap((section: { items: { name: string, id: number }[] }) => section.items)
    .find((item: { name: string }) => item.name === dish) as { id: number } | undefined
  assert(item, 'The group order fixture needs a dish in the seeded menu')
  const productId = item.id

  let guestBill: GroupBill | undefined
  let summary: GroupSplitSummary | undefined
  const held = Promise.withResolvers<void>()
  let holdNext = false
  let waiting = false
  let released = false
  let originalMembers: GroupMember[] | undefined

  async function readMembers(group: typeof first): Promise<GroupMember[]> {
    const response = await group.api.send(`${group.path}?business=${slug}`)
    assert(response.ok)
    return response.body.data.members
  }

  function dishQuantity(members: GroupMember[], guest: string) {
    const lines = members.find(member => member.name === guest)?.lines ?? []
    return lines.filter(line => line.productId === productId).reduce((total, line) => total + line.quantity, 0)
  }

  async function verifyBasket() {
    assert(released && originalMembers, 'Capture the original group and release its old response during the second invitation')
    const expectedQuantity = dishQuantity(originalMembers, first.guest) + 1
    await waitFor(async () => dishQuantity(await readMembers(second), second.guest) === expectedQuantity,
      20_000, { label: 'one additional dish for the new guest in Clara’s group' })
    assert.deepEqual(await readMembers(first), originalMembers, 'The first group must keep its original basket')
    return { firstGroupUnchanged: true, addedProduct: productId, quantity: expectedQuantity, guest: second.guest }
  }

  return {
    first: { link: first.link, host: first.host, guest: first.guest },
    second: { link: second.link, host: second.host, guest: second.guest },
    productId,
    menuAction: `native-menu-item-action-${productId}`,
    classifyEndpoint(pathname: string) {
      return classifyGroupRefreshEndpoint(pathname, first.path, second.path)
    },
    async observe(path: string, method: string, response: Response, extendRelayTimeout: () => void) {
      if (path === second.path + '/split/mine' && method === 'GET' && response.ok)
        guestBill = (await response.clone().json()).data
      if (holdNext && path === first.path && method === 'GET' && response.ok) {
        extendRelayTimeout()
        holdNext = false
        waiting = true
        await held.promise
        released = true
      }
    },
    async holdFirstRefresh() {
      holdNext = true
      await waitFor(() => waiting, 20_000, { label: 'the first invitation’s pending refresh' })
      originalMembers = await readMembers(first)
    },
    async releaseFirstRefresh() {
      held.resolve()
      await waitFor(() => released, 5_000, { label: 'the first invitation’s released refresh' })
    },
    async splitBill() {
      await verifyBasket()
      const host = await second.api.send(second.path + '/lines', 'POST', {
        name: second.host, lines: [{ productId, quantity: 2 }],
      })
      assert.equal(host.status, 200)
      const schedule = await buyerSchedule(origin)
      const locked = await second.api.send(second.path + '/split', 'POST', {
        fulfilment: 'pickup', scheduledFor: schedule.slot, tipCents: 300,
      })
      assert.equal(locked.status, 200, 'Lock the scheduled order for separate payments')
      summary = locked.body.data
      assert.equal(summary?.shares.length, 2)
    },
    async verify() {
      const basket = await verifyBasket()
      const expected = summary?.shares.find(share => share.memberName === second.guest)
      assert(summary && expected && guestBill?.share, 'The installed guest fetched their private bill')
      assert.equal(guestBill.isHost, false)
      assert.equal(guestBill.checkout, undefined)
      assert.equal(guestBill.trackingToken, null)
      assert.equal(guestBill.share.uuid, expected.uuid)
      assert.equal(guestBill.items.length, 1)
      assert.equal(guestBill.items[0]?.quantity, basket.quantity)
      assert.equal(guestBill.share.amountCents, expected.amountCents)
      assert(expected.amountCents > 0 && expected.amountCents < summary.totalCents)
      assert.equal(guestBill.share.amountCents, 859)
      assert.equal(guestBill.includedTaxCents, 121)
      assert.equal(guestBill.share.tipShareCents, 100)
      assert.equal(summary.totalCents, 2577)
      return { ...basket, guestCents: expected.amountCents, totalCents: summary.totalCents }
    },
    close() { held.resolve() },
  }
}
