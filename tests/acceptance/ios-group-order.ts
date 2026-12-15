import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { GroupView } from '../../app/Actions/Order/group'
import type { GroupResumeTrace } from '../../resources/lib/native-group-resume'
import type { ShareSheetStageTiming } from './ios-share-sheet-diagnostics'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { GROUP_RESUME_TRACE_HEADER, parseGroupResumeTrace, summarizeGroupResumeStages } from '../../resources/lib/native-group-resume'
import { dish, slug } from './android-checkout'
import { createGroupOrderVisitor, guestTotal, prepareGroupOrderFixture } from './group-order-fixture'

export async function prepareIosGroupOrder(origin: string) {
  const fixture = await prepareGroupOrderFixture(origin)

  const participant = createGroupOrderVisitor(origin)
  const held = Promise.withResolvers<void>()
  const checkedOldRead = Promise.withResolvers<void>()
  const reads: { startedAt: number, receivedAtEpoch: number, respondedAt?: number, clientTrace?: GroupResumeTrace | null }[] = []
  const groupPollMs = 5_000
  const participantName = 'Background Guest'
  let hostPath = ''
  let holdBeforeBackground = false
  let oldReadHeld = false
  let oldReadReleased = false
  let checkingOldRead = false
  let resumedAt = 0
  let resumedAtEpoch = 0
  let activationReturnedAt = 0
  let backgroundReads = -1
  let groupSubmitAt = 0
  let groupCreateStartedAt = 0
  let groupCreateCompletedAt = 0
  let sheetAttachedAt = 0
  let copyVisibleAt = 0
  let copyTappedAt = 0

  // Count starts even if a background request fails or returns after activation.
  // Never retain the invitation path, group code, tokens, or URLs in timing evidence.
  function beginHostRead(path: string, method: string, startedAt: number, headers?: Headers) {
    if (method === 'POST' && path === '/api/groups' && !groupCreateStartedAt)
      groupCreateStartedAt = startedAt
    if (method !== 'GET' || path !== hostPath)
      return undefined
    const clientTrace = parseGroupResumeTrace(headers?.get(GROUP_RESUME_TRACE_HEADER))
    const read: typeof reads[number] = { startedAt, receivedAtEpoch: Date.now(), clientTrace }
    reads.push(read)
    return read
  }

  function observeNote(note: string) {
    const now = performance.now()
    if (note === 'tapid native-group-submit: ok' && !groupSubmitAt)
      groupSubmitAt = now
    else if (note === 'PASS expectid ShareSheet.RemoteContainerView' && !sheetAttachedAt)
      sheetAttachedAt = now
    else if (note === 'PASS expectexact Copy' && !copyVisibleAt)
      copyVisibleAt = now
    else if (note === 'tapexact Copy: ok' && !copyTappedAt)
      copyTappedAt = now
  }

  function shareSheetTiming(): ShareSheetStageTiming {
    const delta = (start: number, end: number) => (start && end ? Math.round(end - start) : null)
    return {
      submitToGroupCreatedMs: delta(groupSubmitAt, groupCreateCompletedAt),
      groupCreateMs: delta(groupCreateStartedAt, groupCreateCompletedAt),
      submitToSheetAttachedMs: delta(groupSubmitAt, sheetAttachedAt),
      groupCreatedToSheetAttachedMs: delta(groupCreateCompletedAt, sheetAttachedAt),
      sheetAttachedToCopyMs: delta(sheetAttachedAt, copyVisibleAt),
      submitToCopyMs: delta(groupSubmitAt, copyVisibleAt),
      copyToTappedMs: delta(copyVisibleAt, copyTappedAt),
    }
  }

  function resumeTiming() {
    if (!resumedAt)
      return { backgroundReads }
    const afterResume = reads.filter(read => read.startedAt >= resumedAt)
    const firstRead = afterResume[0]
    const responses = afterResume.flatMap(read => read.respondedAt === undefined ? [] : [read.respondedAt])
    const stages = summarizeGroupResumeStages(resumedAtEpoch, firstRead?.receivedAtEpoch, firstRead?.clientTrace)
    return {
      backgroundReads,
      // XCTest can return from activate() after the app starts its first read.
      activationCheckpointMs: activationReturnedAt ? Math.round(activationReturnedAt - resumedAt) : null,
      firstRequestMs: firstRead ? Math.round(firstRead.startedAt - resumedAt) : null,
      resumeMs: responses.length ? Math.round(Math.min(...responses) - resumedAt) : null,
      ...stages,
    }
  }

  async function observe(path: string, method: string, response: Response, extendRelayTimeout: () => void, hostRead?: typeof reads[number]) {
    if (path === '/api/groups' && method === 'POST' && response.status === 201) {
      if (!groupCreateCompletedAt)
        groupCreateCompletedAt = performance.now()
      const { data } = await response.clone().json() as { data: GroupView }
      assert.match(data.code, /^[a-z0-9]{20,40}$/)
      hostPath = `/api/groups/${data.code}`
    }
    if (hostRead && response.ok) {
      hostRead.respondedAt = performance.now()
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
        resumedAtEpoch = Date.now()
        return true
      }
      case 'host-activated':
        activationReturnedAt = performance.now()
        return true
      case 'release-host-basket':
        checkingOldRead = true
        held.resolve()
        await waitFor(() => oldReadReleased, 5_000, { label: 'the outdated host basket response' })
        return true
      case 'verified-host-basket':
        checkingOldRead = false
        checkedOldRead.resolve()
        return true
      case 'split-second-group':
        await fixture.splitBill()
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
      // Separate guest-session + POST /api/groups + UIKit sheet presentation
      // from the 15 s window for the out-of-process ShareSheet Copy action.
      { command: 'expectid', text: 'ShareSheet.RemoteContainerView', seconds: 25 },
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
      { command: 'exec', name: 'host-activated' },
      { command: 'scrollto', text: participantName },
      // The guest's name can sit just above the checkout bar with the dish below it.
      { command: 'scrollto', text: `2 × ${dish}` },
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
      { command: 'exec', name: 'split-second-group' },
      { command: 'expectid', text: 'native-share-total', seconds: 25 },
      { command: 'labelid', id: 'native-share-total', text: guestTotal },
      { command: 'scrollto', text: 'native-share-pay' },
      { command: 'labelid', id: 'native-share-pay', text: 'Pay my share' },
      { command: 'terminate' },
      { command: 'launch' },
      { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
      { command: 'openurl', url: `tipami://places/${slug}` },
      { command: 'expectid', text: 'native-share-total', seconds: 35 },
      { command: 'labelid', id: 'native-share-total', text: guestTotal },
      { command: 'scrollto', text: 'native-share-pay' },
      { command: 'labelid', id: 'native-share-pay', text: 'Pay my share' },
      { command: 'shot', name: 'private-guest-bill' },
    ] satisfies SimulatorStep[],
    beginHostRead,
    observe,
    observeNote,
    checkpoint,
    resumeTiming,
    shareSheetTiming,
    async verify() {
      const timing = resumeTiming()
      assert(resumedAt > 0 && activationReturnedAt >= resumedAt && oldReadReleased)
      assert(timing.resumeMs != null && timing.firstRequestMs != null, 'A fresh basket request succeeded on resume')
      assert(timing.resumeMs < groupPollMs, `The host must refresh before the usual five-second poll (observed ${timing.resumeMs} ms)`)
      return { ...await fixture.verify(), shareSheet: shareSheetTiming(), hostResume: { ...timing, guestQuantity: 2 } }
    },
    close() {
      held.resolve()
      checkedOldRead.resolve()
      fixture.close()
    },
  }
}
