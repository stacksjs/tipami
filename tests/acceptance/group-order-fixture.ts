import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { createNativeApi } from '../../resources/functions/native-api'
import { dish, slug } from './android-checkout'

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

  return {
    first: { link: first.link, host: first.host, guest: first.guest },
    second: { link: second.link, host: second.host, guest: second.guest },
    productId,
    menuAction: `native-menu-item-action-${productId}`,
    async observe(path: string, method: string, response: Response, extendRelayTimeout: () => void) {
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
    async verify() {
      assert(released && originalMembers, 'Capture the original group and release its old response during the second invitation')
      const expectedQuantity = dishQuantity(originalMembers, first.guest) + 1
      await waitFor(async () => dishQuantity(await readMembers(second), second.guest) === expectedQuantity,
        20_000, { label: 'one additional dish for the new guest in Clara’s group' })
      assert.deepEqual(await readMembers(first), originalMembers, 'The first group must keep its original basket')
      return { firstGroupUnchanged: true, addedProduct: productId, quantity: expectedQuantity, guest: second.guest }
    },
    close() { held.resolve() },
  }
}
