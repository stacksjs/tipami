import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { GroupView } from '../../app/Actions/Order/group'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { dish, slug } from './android-checkout'
import { createGroupOrderVisitor, prepareGroupOrderFixture } from './group-order-fixture'

export async function prepareIosGroupOrder(origin: string) {
  const fixture = await prepareGroupOrderFixture(origin)

  const participant = createGroupOrderVisitor(origin)
  const held = Promise.withResolvers<void>()
  const checkedOldRead = Promise.withResolvers<void>()
  const reads: number[] = []
  const groupPollMs = 5_000
  const participantName = 'Background Guest'
  let hostPath = ''
  let holdBeforeBackground = false
  let oldReadHeld = false
  let oldReadReleased = false
  let checkingOldRead = false
  let resumedAt = 0
  let backgroundReads = -1

  async function observe(path: string, method: string, response: Response, extendRelayTimeout: () => void) {
    if (path === '/api/groups' && method === 'POST' && response.status === 201) {
      const { data } = await response.clone().json() as { data: GroupView }
      assert.match(data.code, /^[a-z0-9]{20,40}$/)
      hostPath = `/api/groups/${data.code}`
    }
    if (path === hostPath && method === 'GET' && response.ok) {
      reads.push(performance.now())
      if (holdBeforeBackground) {
        extendRelayTimeout()
        holdBeforeBackground = false
        const { data } = await response.clone().json() as { data: GroupView }
        assert(!data.members.some(member => member.name === participantName), 'The held response must predate the guest item')
        oldReadHeld = true
        await held.promise
        oldReadReleased = true
      }
      else if (checkingOldRead) {
        // Keep a later poll from replacing the old state before XCTest can see it.
        extendRelayTimeout()
        await checkedOldRead.promise
      }
    }
    await fixture.observe(path, method, response, extendRelayTimeout)
  }

  async function checkpoint(name: string) {
    switch (name) {
      case 'hold-host-basket':
        assert(hostPath, 'The installed app started the group order')
        holdBeforeBackground = true
        await waitFor(() => oldReadHeld, 15_000, { label: 'the pre-background basket read' })
        return true
      case 'update-host-basket': {
        const startReads = reads.length
        const response = await participant.send(`${hostPath}/lines`, 'POST', {
          name: participantName, lines: [{ productId: fixture.productId, quantity: 2 }],
        })
        assert.equal(response.status, 200, 'A separate guest adds two portions to the same group through the real API')
        await Bun.sleep(groupPollMs + 600)
        backgroundReads = reads.length - startReads
        assert.equal(backgroundReads, 0, 'The suspended host must not poll during a full refresh interval')
        resumedAt = performance.now()
        return true
      }
      case 'release-host-basket':
        checkingOldRead = true
        held.resolve()
        await waitFor(() => oldReadReleased, 5_000, { label: 'the outdated host basket response' })
        return true
      case 'verified-host-basket':
        checkingOldRead = false
        checkedOldRead.resolve()
        return true
      case 'hold-first-group-refresh':
        await fixture.holdFirstRefresh()
        return true
      case 'release-first-group-refresh':
        await fixture.releaseFirstRefresh()
        return true
      default:
        return false
    }
  }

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
      { command: 'openurl', url: `tipami://places/${slug}` },
      { command: 'scrollto', text: 'native-place-group' },
      { command: 'tapid', text: 'native-place-group' },
      { command: 'expectexact', text: 'Start a group order', seconds: 25 },
      { command: 'typeid', id: 'native-group-name', text: 'Resume Host' },
      { command: 'return' },
      { command: 'tapid', text: 'native-group-submit' },
      { command: 'expectexact', text: 'Copy', seconds: 15 },
      { command: 'tapexact', text: 'Copy' },
      // Copy dismisses the system sheet asynchronously. Verify the host can
      // reach Share again, then check that UIKit removed the outgoing sheet.
      { command: 'expectid', text: 'native-group-banner', seconds: 25 },
      { command: 'scrollto', text: 'native-group-share' },
      { command: 'absentid', text: 'ShareSheet.RemoteContainerView' },
      { command: 'exec', name: 'hold-host-basket' },
      { command: 'home' },
      { command: 'exec', name: 'update-host-basket' },
      { command: 'activate' },
      { command: 'scrollto', text: participantName },
      { command: 'expectexact', text: `2 × ${dish}`, seconds: 15 },
      { command: 'exec', name: 'release-host-basket' },
      { command: 'delay', milliseconds: 500 },
      { command: 'expectexact', text: `2 × ${dish}`, seconds: 10 },
      { command: 'labelid', id: 'native-review-checkout', text: 'View basket · 2' },
      { command: 'exec', name: 'verified-host-basket' },
      { command: 'shot', name: 'resumed-group-basket' },
      { command: 'scrollto', text: 'native-group-cancel' },
      { command: 'tapid', text: 'native-group-cancel' },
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
    observe,
    checkpoint,
    async verify() {
      const firstAfterResume = reads.find(started => started >= resumedAt)
      assert(resumedAt > 0 && firstAfterResume !== undefined && oldReadReleased)
      const resumeMs = Math.round(firstAfterResume - resumedAt)
      assert(resumeMs < groupPollMs, `The host must refresh before the usual five-second poll (observed ${resumeMs} ms)`)
      return { ...await fixture.verify(), hostResume: { backgroundReads, resumeMs, guestQuantity: 2 } }
    },
    close() {
      held.resolve()
      checkedOldRead.resolve()
      fixture.close()
    },
  }
}
