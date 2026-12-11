import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { prepareGroupOrderFixture } from './group-order-fixture'

export async function prepareIosGroupOrder(origin: string) {
  const fixture = await prepareGroupOrderFixture(origin)

  const banner = (host: string) => `You're adding to ${host}'s group order.`
  function invitation({ link, host, guest }: typeof fixture.first): SimulatorStep[] {
    return [
      { command: 'openurl', url: `tipami://${link}` },
      { command: 'expectexact', text: 'Join the group order', seconds: 35 },
      { command: 'expectexact', text: banner(host), seconds: 25 },
      { command: 'typeid', id: 'native-group-name', text: guest },
      { command: 'return' },
      { command: 'tapid', text: 'native-group-submit' },
      { command: 'scrollto', text: `Adding as ${guest}` },
      { command: 'expectexact', text: `Adding as ${guest}`, seconds: 35 },
    ]
  }

  return {
    steps: [
      ...invitation(fixture.first),
      { command: 'exec', name: 'hold-first-group-refresh' },
      ...invitation(fixture.second),
      { command: 'exec', name: 'release-first-group-refresh' },
      { command: 'scrollto', text: banner(fixture.second.host) },
      { command: 'expectexact', text: banner(fixture.second.host), seconds: 25 },
      { command: 'scrollto', text: fixture.menuAction },
      { command: 'tapid', text: fixture.menuAction },
      { command: 'tapid', text: 'native-dish-add-cta' },
      { command: 'shot', name: 'second-group-order' },
    ] satisfies SimulatorStep[],
    observe: fixture.observe,
    async checkpoint(name: string) {
      if (name === 'hold-first-group-refresh')
        await fixture.holdFirstRefresh()
      else if (name === 'release-first-group-refresh')
        await fixture.releaseFirstRefresh()
      else
        return false
      return true
    },
    verify: fixture.verify,
    close: fixture.close,
  }
}
