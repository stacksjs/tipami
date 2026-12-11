import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { createNativeApi } from '../../resources/functions/native-api'
import { dish, slug } from './android-checkout'

export async function prepareIosGroupOrder(origin: string) {
  assert.equal(new URL(origin).hostname, '127.0.0.1', 'Use an isolated local demo for this journey')

  async function start(name: string) {
    const store = new Map([['tipami.visitor', crypto.randomUUID().replaceAll('-', '')]])
    const api = createNativeApi({
      secureStorage: { get: key => store.get(key), set: (key, value) => { store.set(key, value) } },
    }, origin)
    const reply = await api.send('/api/groups', 'POST', { businessSlug: slug, name })
    assert.equal(reply.status, 201, 'Create an invitation through Tipami’s group order API')
    const code = String(reply.body?.data?.code)
    assert.match(code, /^[a-z0-9]{20,40}$/)
    return { api, path: `/api/groups/${code}`, link: `tipami://places/${slug}?group=${code}` }
  }

  const first = await start('Ada')
  const second = await start('Clara')
  const menu = await second.api.send(`/api/businesses/${slug}/menu`)
  assert(menu.ok)
  const item = menu.body?.data?.sections.flatMap((section: { items: { name: string, id: number }[] }) => section.items)
    .find((item: { name: string }) => item.name === dish) as { id: number } | undefined
  assert(item, 'The group order fixture needs a dish in the seeded menu')

  const held = Promise.withResolvers<void>()
  let holdNext = false
  let waiting = false
  let released = false
  const firstBanner = 'You\'re adding to Ada\'s group order.'
  const secondBanner = 'You\'re adding to Clara\'s group order.'

  function invitation(link: string, banner: string, name: string): SimulatorStep[] {
    return [
      { command: 'openurl', url: link },
      { command: 'expectexact', text: 'Join the group order', seconds: 35 },
      { command: 'expectexact', text: banner, seconds: 25 },
      { command: 'typeid', id: 'native-group-name', text: name },
      { command: 'return' },
      { command: 'tapid', text: 'native-group-submit' },
      { command: 'scrollto', text: `Adding as ${name}` },
      { command: 'expectexact', text: `Adding as ${name}`, seconds: 35 },
    ]
  }

  return {
    steps: [
      ...invitation(first.link, firstBanner, 'Ben'),
      { command: 'exec', name: 'hold-first-group-refresh' },
      ...invitation(second.link, secondBanner, 'Benny'),
      { command: 'exec', name: 'release-first-group-refresh' },
      { command: 'scrollto', text: secondBanner },
      { command: 'expectexact', text: secondBanner, seconds: 25 },
      { command: 'scrollto', text: `native-menu-item-action-${item.id}` },
      { command: 'tapid', text: `native-menu-item-action-${item.id}` },
      { command: 'tapid', text: 'native-dish-add-cta' },
      { command: 'shot', name: 'second-group-order' },
    ] satisfies SimulatorStep[],
    async observe(path: string, method: string, response: Response, extendRelayTimeout: () => void) {
      if (holdNext && path === first.path && method === 'GET' && response.ok) {
        extendRelayTimeout()
        holdNext = false
        waiting = true
        await held.promise
        released = true
      }
    },
    async checkpoint(name: string) {
      if (name === 'hold-first-group-refresh') {
        holdNext = true
        await waitFor(() => waiting, 20_000, { label: 'the first invitation’s pending refresh' })
        return true
      }
      if (name === 'release-first-group-refresh') {
        held.resolve()
        await waitFor(() => released, 5_000, { label: 'the first invitation’s released refresh' })
        return true
      }
      return false
    },
    async verify() {
      assert(released, 'The old response must be released during the second invitation')
      await waitFor(async () => {
        const state = await second.api.send(`${second.path}?business=${slug}`)
        assert(state.ok)
        const member = state.body?.data?.members.find((member: { name: string }) => member.name === 'Benny')
        return member?.lines.some((line: { productId: number, quantity: number }) => line.productId === item.id && line.quantity === 1)
      }, 20_000, { label: 'the new guest’s dish in Clara’s group' })
      const original = await first.api.send(`${first.path}?business=${slug}`)
      assert(original.ok)
      assert.equal(original.body?.data?.lineCount, 0, 'The first group must stay empty')
      console.log('iOS joined a second group while the first group refreshed and added one dish to the second group only.')
      return { originalGroupLines: 0, addedProduct: item.id, guest: 'Benny' }
    },
    close() { held.resolve() },
  }
}
