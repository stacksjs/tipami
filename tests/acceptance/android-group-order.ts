import type {
  AndroidGroupOrderDiagnostics,
  AndroidGroupOrderPhase,
  AndroidGroupOrderStage,
  GroupRefreshObservation,
  InvitationTiming,
} from './android-group-order-diagnostics'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { GROUP_LOAD_HEADER, parseGroupLoad } from '../../resources/lib/native-group-resume'
import { slug } from './support/demo-kitchen'
import { packageName, startAndroidDevice } from './android-device'
import {
  buildAndroidGroupOrderDiagnostics,
  sanitizeScrollGestures,
  summarizeAndroidPlaceScreenPosition,
  summarizeGroupRefreshPayload,
} from './android-group-order-diagnostics'
import { guestTotal, prepareGroupOrderFixture } from './group-order-fixture'

const [apk, , artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
const origin = Bun.env.APP_URL ?? 'http://localhost:17227'
const fixture = await prepareGroupOrderFixture(origin)
const device = await startAndroidDevice(sdk, artifacts)

const startedAt = performance.now()
const invitations: Record<'first' | 'second', InvitationTiming> = { first: {}, second: {} }
let invitationStarted = 0
const invitationElapsed = () => Math.round(performance.now() - invitationStarted)
let phase: AndroidGroupOrderPhase = 'before-split'
let stage: AndroidGroupOrderStage = 'first-invitation'
let initialBillVerified = false
let postRestartVerified = false
let pidBeforeRestart = ''
const groupRefreshes: GroupRefreshObservation[] = []
const checkpoints: AndroidGroupOrderDiagnostics['checkpoints'] = {}

const relay = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request, server) {
    const { pathname, search } = new URL(request.url)
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    server.timeout(request, 21)
    const endpoint = fixture.classifyEndpoint(pathname)
    const requestStarted = performance.now()
    const requestPhase = phase
    const requestStage = stage
    const invitation = stage === 'first-invitation' && endpoint === 'first-group' ? invitations.first
      : stage === 'second-invitation' && endpoint === 'second-group' ? invitations.second : undefined
    const openedAt = invitationStarted
    // All relay observations use the link-open clock. Do not subtract device
    // timestamps or retain URLs, credentials or invitation identifiers.
    const listing = '/api/businesses/' + slug
    const resource = pathname === listing ? 'listing' : pathname === listing + '/menu' ? 'menu' : undefined
    const coldRead = requestStage === 'first-invitation' && request.method === 'GET' && resource && !invitations.first[resource]
      ? resource : undefined
    if (coldRead)
      invitations.first[coldRead] = { requestMs: invitationElapsed() }
    const firstRead = request.method === 'GET' && invitation && invitation.requestMs === undefined
    if (firstRead && invitation) {
      invitation.requestMs = invitationElapsed()
      const load = parseGroupLoad(headers.get(GROUP_LOAD_HEADER))
      if (load)
        invitation.load = load
    }
    headers.delete(GROUP_LOAD_HEADER)
    const response = await fetch(new URL(pathname + search, origin), {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    if (coldRead)
      invitations.first[coldRead]!.responseMs = Math.round(performance.now() - openedAt)
    if (firstRead && invitation)
      invitation.responseMs = Math.round(performance.now() - openedAt)
    if (endpoint) {
      let summary = {}
      try {
        const body = await response.clone().json()
        summary = summarizeGroupRefreshPayload(endpoint, body)
      }
      catch {}
      groupRefreshes.push({
        atMs: Math.round(performance.now() - startedAt),
        phase: requestPhase,
        stage: requestStage,
        endpoint,
        method: request.method,
        status: response.status,
        ok: response.ok,
        elapsedMs: Math.round(performance.now() - requestStarted),
        ...summary,
      })
    }
    await fixture.observe(pathname, request.method, response, () => server.timeout(request, 90))
    return response
  },
})

// UI Automator supplies XML attributes and can escape punctuation in labels.
const incoming = (host: string) => new RegExp(`${host}.* group order\\.$`)

async function openInvitation({ link, host }: typeof fixture.first) {
  const timing = stage === 'first-invitation' ? invitations.first : invitations.second
  invitationStarted = performance.now()
  await device.open(link)
  timing.openReturnedMs = invitationElapsed()
  await device.visible('Join the group order')
  timing.sheetVisibleMs = invitationElapsed()
  await device.visible(incoming(host))
  timing.hostVerifiedMs = invitationElapsed()
}

async function join(guest: string) {
  await device.enterText('native-group-name', guest)
  await device.press('native-group-submit')
  await device.visible(`Adding as ${guest}`, 'down', false, undefined, undefined, 'native-place-scroll')
}

async function currentProcessState(): Promise<AndroidGroupOrderDiagnostics['process']> {
  if (!pidBeforeRestart)
    return 'unknown'
  const after = await device.adb('shell', 'pidof', packageName).catch(() => '')
  if (!after)
    return 'stopped'
  return after === pidBeforeRestart ? 'same' : 'restarted'
}

try {
  await device.adb('reverse', 'tcp:17227', `tcp:${relay.port}`)
  await device.adb('install', apk)
  stage = 'first-invitation'
  await openInvitation(fixture.first)
  await join(fixture.first.guest)
  await fixture.holdFirstRefresh()
  stage = 'second-invitation'
  await openInvitation(fixture.second)
  await fixture.releaseFirstRefresh()
  await join(fixture.second.guest)
  await device.visible(incoming(fixture.second.host))
  stage = 'add-dish'
  await device.press(fixture.menuAction, 'down', 'native-place-scroll')
  await device.press('native-dish-add-cta')
  await device.screenshot('second-group-order')
  stage = 'split-bill'
  await fixture.splitBill()
  checkpoints.afterSplit = summarizeAndroidPlaceScreenPosition(await device.uiNodes(), guestTotal)

  // Initial guest-share check before force-stopping the installed app.
  phase = 'initial-bill'
  stage = 'initial-guest-share'
  await device.visible(guestTotal, 'up', false, undefined, undefined, 'native-place-scroll')
  stage = 'initial-pay-my-share'
  await device.visible('Pay my share', 'down', false, undefined, undefined, 'native-place-scroll')
  initialBillVerified = true
  checkpoints.afterInitialBill = summarizeAndroidPlaceScreenPosition(await device.uiNodes(), guestTotal)

  // Post-restart check: verify the exact guest amount survives process termination.
  phase = 'post-restart'
  stage = 'restart-reopen'
  pidBeforeRestart = await device.adb('shell', 'pidof', packageName).catch(() => '')
  await device.adb('shell', 'am', 'force-stop', packageName)
  await device.open('places/' + slug)
  checkpoints.afterRestartOpen = summarizeAndroidPlaceScreenPosition(await device.uiNodes(), guestTotal)
  stage = 'post-restart-guest-share'
  await device.visible(guestTotal, 'down', false, undefined, undefined, 'native-place-scroll')
  stage = 'post-restart-pay-my-share'
  await device.visible('Pay my share', 'down', true, undefined, undefined, 'native-place-scroll')
  postRestartVerified = true

  phase = 'verify'
  stage = 'verify'
  const evidence = await fixture.verify()
  assert(invitations.first.load, 'Cold launch must report restaurant and basket readiness')
  for (const read of [invitations.first.listing, invitations.first.menu]) {
    assert(read && read.responseMs !== undefined && read.requestMs <= read.responseMs, 'Missing cold restaurant request timing')
    assert(invitations.first.requestMs !== undefined && read.responseMs <= invitations.first.requestMs, 'Invitation preceded restaurant verification')
  }
  for (const timing of Object.values(invitations)) {
    assert(timing.requestMs !== undefined && timing.responseMs !== undefined, 'Missing invitation request timing')
    assert(timing.sheetVisibleMs !== undefined && timing.hostVerifiedMs !== undefined, 'Missing invitation visibility timing')
  }
  const diagnostics = buildAndroidGroupOrderDiagnostics({
    phase,
    stage,
    initialBillVerified,
    postRestartVerified,
    process: await currentProcessState(),
    invitations,
    checkpoints,
    groupRefreshes,
    scrollGestures: sanitizeScrollGestures(device.scrollGestures, guestTotal),
  })
  await device.screenshot('private-guest-bill')
  await Bun.write(resolve(artifacts, 'group-order.json'), JSON.stringify({ ...evidence, diagnostics }, null, 2))
  console.log('Android joined a second group during an earlier refresh and added one dish to the second group only.')
}
catch (error) {
  await device.screenshot('failed-group-order').catch(() => {})
  const failureNodes = await device.uiNodes().catch(() => [])
  checkpoints.onFailure = summarizeAndroidPlaceScreenPosition(failureNodes, guestTotal)
  const diagnostics = buildAndroidGroupOrderDiagnostics({
    phase,
    stage,
    initialBillVerified,
    postRestartVerified,
    process: await currentProcessState(),
    invitations,
    checkpoints,
    groupRefreshes,
    scrollGestures: sanitizeScrollGestures(device.scrollGestures, guestTotal),
  })
  await Bun.write(resolve(artifacts, 'failed-group-order-ui.json'), JSON.stringify(failureNodes, null, 2))
  await Bun.write(resolve(artifacts, 'failed-group-order-diagnostics.json'), JSON.stringify(diagnostics, null, 2))
  console.error('Android group order failed', {
    phase,
    stage,
    initialBillVerified,
    postRestartVerified,
    process: diagnostics.process,
    positionBand: checkpoints.onFailure.positionBand,
    groupBannerVisible: checkpoints.onFailure.groupBannerVisible,
    shareTotalVisible: checkpoints.onFailure.shareTotalVisible,
    shareTotalMatchesExpected: checkpoints.onFailure.shareTotalMatchesExpected,
    payMyShareVisible: checkpoints.onFailure.payMyShareVisible,
    recentGroupRefreshes: diagnostics.groupRefreshes.slice(-5),
  })
  const message = error instanceof Error ? error.message : String(error)
  throw new Error(`[${phase}/${stage}] ${message}`, { cause: error })
}
finally {
  fixture.close()
  relay.stop(true)
  await device.dispose()
}
