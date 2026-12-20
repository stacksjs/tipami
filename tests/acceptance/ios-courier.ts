import type { Database } from 'bun:sqlite'
import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './android-checkout'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import type { CourierFix } from '../../resources/functions/courier-recording'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import type { CourierStopTrace } from '../../resources/lib/native-courier-stop'
import { COURIER_STOP_TRACE_HEADER, parseCourierStopTrace } from '../../resources/lib/native-courier-stop'
import { acceptanceCopy } from './android-checkout'
import { fixturePin, requireHandoverPin } from './handover-fixture'
import { openIosDestination } from './ios-navigation'
import { inspectRecording, recordingStopped } from './ios-recording'

const foreground = [34.0257, -118.4917] as const
// A short move reflects the few seconds between the two simulated fixes.
const background = [34.0258, -118.4916] as const
const stopped = [34.0315, -118.4838] as const

export function prepareCourierJourney(database: Database, simulator: () => string | undefined, bundleId: string, locale: AcceptanceLocale = 'en', fromHome = true) {
  const copy = acceptanceCopy(locale)
  const language = nativeLanguageOptions.find(option => option.code === locale)
  assert(language)
  const sharing = copy.t('courier.share_position')
  const stopSharing = copy.t('courier.stop_sharing')
  const locationToggle = 'native-courier-location-toggle'
  const onMyWay = copy.t('courier.on_my_way')
  const pickedUp = copy.t('courier.picked_it_up')
  const handedOver = copy.t('courier.handed_it_over')
  const assignment = database.query<{ courierId: number, routeId: number, code: string, email: string }, []>(`
    SELECT c.id AS courierId, r.id AS routeId, o.tracking_token AS code, u.email
    FROM couriers c JOIN users u ON u.id = c.user_id
    JOIN delivery_routes r ON r.courier_id = c.id
    JOIN delivery_stops s ON s.delivery_route_id = r.id AND s.type = 'pickup'
    JOIN orders o ON o.id = s.order_id
    WHERE c.name = 'Rosa Delgado' AND r.status = 'planned'
    ORDER BY r.id LIMIT 1
  `).get()
  assert(assignment && /^[a-f0-9]{24}$/.test(assignment.code), 'The seed must include Rosa’s assigned pickup')
  const { courierId, routeId, code, email } = assignment
  const consolePath = `/api/courier/${courierId}/console`
  const pingsPath = `/api/courier/${courierId}/pings`
  const trackingPath = '/api/orders/track/' + code
  const countFix = database.query<{ count: number }, [number, number, string, number, number]>(`
    SELECT count(*) AS count FROM courier_pings
    WHERE courier_id = ? AND delivery_route_id = ? AND recorded_at = ? AND latitude = ? AND longitude = ?
  `)
  const routeCount = database.query<{ count: number }, [number]>('SELECT count(*) AS count FROM courier_pings WHERE delivery_route_id = ?')
  const matchingFixRoutes = database.query<{ routeId: number | null }, [number, string, number, number]>(`
    SELECT delivery_route_id AS routeId FROM courier_pings
    WHERE courier_id = ? AND recorded_at = ? AND latitude = ? AND longitude = ?
  `)

  let acceptedLogin: string | undefined
  let relaunch = false
  let sessionRestored = false
  const accessRequests: {
    endpoint: 'login' | 'viewer' | 'console'
    authorization: 'fixture' | 'different' | 'missing'
    startedAt: number
    elapsedMs?: number
    status?: number | null
    relayStatus?: 502 | 504
  }[] = []
  const stopRequests: {
    stopId: number
    action: string
    authorization: 'fixture' | 'different' | 'missing'
    startedAt: number
    status?: number | null
    elapsedMs?: number
  }[] = []
  const stopAttempts: Array<CourierStopTrace & { observedAt: number }> = []
  const positionRequests: { status: number | null, accepted?: number, rejected?: number }[] = []
  let outage = false
  let failedUploads = 0
  let foregroundFix: CourierFix | undefined
  let backgroundFix: CourierFix | undefined
  const stopChecks: ReturnType<typeof inspectRecording>['evidence'][] = []
  let confirmedStop = false
  let delivered = false

  // The controller allows 90 seconds per checkpoint. Share one minute across
  // its simulator commands, reserving the remainder for recording and upload.
  const simulatorCommands: Array<{ action: string, elapsedMs: number, status: number, timedOut: boolean }> = []
  const simulatorDeadline = () => AbortSignal.timeout(60_000)

  async function simctl(signal: AbortSignal, action: string, ...args: string[]) {
    signal.throwIfAborted()
    const started = performance.now()
    const device = simulator()
    assert(device, 'The courier journey requires the booted test simulator')
    const child = Bun.spawn(['xcrun', 'simctl', action, device, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      signal,
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    simulatorCommands.push({ action, elapsedMs: Math.round(performance.now() - started), status, timedOut: signal.aborted })
    signal.throwIfAborted()
    assert.equal(status, 0, action === 'location' ? 'simctl location failed' : `simctl ${action} failed${stderr ? ': ' + stderr.trim() : ''}`)
    return stdout.trim()
  }

  const recordingChecks: Array<{
    phase: 'foreground' | 'background'
    stage: 'before' | 'saved' | 'failure' | 'afterFailure'
    elapsedMs: number
    observations: number
    archive: ReturnType<typeof inspectRecording>['evidence']
  }> = []
  let afterFailure: (() => Promise<void>) | undefined

  // Both samples belong to the same installation after relaunch. Locate it
  // while foregrounded so the background interval only measures recording.
  let recordingDirectory: string | undefined
  async function sample(target: readonly [number, number]) {
    const dir = recordingDirectory
    assert(dir, 'Locate the native recording before checking courier positions')
    const read = (name: string) => Bun.file(join(dir, name)).text().catch((error) => {
      if (error.code === 'ENOENT')
        return null
      throw error
    })
    const [state, archive] = await Promise.all([
      read('craft-location-recording-state.json'),
      read('craft-location-recording.jsonl'),
    ])
    return inspectRecording(state, archive, target)
  }

  async function record(phase: 'foreground' | 'background') {
    const deadline = simulatorDeadline()
    const target = phase === 'foreground' ? foreground : background
    if (phase === 'foreground') {
      const container = await simctl(deadline, 'get_app_container', bundleId, 'data')
      assert(container.startsWith('/'), 'Expected the installed app data directory')
      recordingDirectory = join(container, 'Library/Application Support')
    }
    const started = performance.now()
    let observations = 0
    function note(stage: typeof recordingChecks[number]['stage'], result: Awaited<ReturnType<typeof sample>>) {
      recordingChecks.push({ phase, stage, elapsedMs: Math.round(performance.now() - started), observations, archive: result.evidence })
    }
    const before = await sample(target)
    note('before', before)
    await simctl(deadline, 'location', 'set', target.join(','))
    let latest = before
    try {
      const fix = await waitFor(async () => {
        observations++
        latest = await sample(target)
        return latest.fix
      }, 7_000, { label: 'Core Location saved the simulated position in the native recording' })
      note('saved', latest)
      return fix
    }
    catch (error) {
      note('failure', latest)
      // The driver captures the failed screen before exporting diagnostics.
      // A later write is evidence only and cannot satisfy the original deadline.
      afterFailure = async () => note('afterFailure', await sample(target))
      throw error
    }
  }

  function stored(fix: CourierFix) {
    return countFix.get(courierId, routeId, new Date(Math.floor(fix.timestamp)).toISOString(), fix.latitude, fix.longitude)!.count
  }

  const openCourier: SimulatorStep[] = [
    { command: 'openurl', url: 'tipami://courier' },
    { command: 'expectid', text: 'native-courier-scroll', seconds: 45 },
    { command: 'expectexact', text: 'Rosa Delgado', seconds: 35 },
  ]
  const selectLanguage: SimulatorStep[] = locale === 'en' ? [] : [
    { command: 'tapid', text: `native-language-${locale}` },
    { command: 'expectexact', text: copy.t('native.account.language_selected', { language: language.label }), seconds: 20 },
    { command: 'labelid', id: `native-language-${locale}`, text: copy.t('native.account.language_selected', { language: language.label }) },
  ]
  const handover: SimulatorStep[] = []
  if (locale === 'de') {
    requireHandoverPin(code)
    handover.push(
      { command: 'scrollto', text: 'native-courier-pin' },
      { command: 'typeid', id: 'native-courier-pin', text: fixturePin },
      { command: 'scrollto', text: handedOver },
    )
  }
  const steps: SimulatorStep[] = [
    ...openIosDestination(acceptanceCopy('en').t('nav.account'), fromHome),
    { command: 'expectid', text: 'native-account-scroll' },
    { command: 'expectid', text: `native-language-${locale}` },
    { command: 'shot', name: `courier-account-before-sign-in-${locale}` },
    ...selectLanguage,
    { command: 'scrollto', text: 'native-account-email' },
    { command: 'typeid', id: 'native-account-email', text: email },
    { command: 'typeid', id: 'native-account-password', text: DEMO_PASSWORD },
    { command: 'return' },
    { command: 'scrollto', text: copy.t('account.sign_in') },
    { command: 'tapexact', text: copy.t('account.sign_in') },
    { command: 'expectexact', text: copy.t('nav.sign_out'), seconds: 45 },
    { command: 'terminate' },
    { command: 'exec', name: 'courier-relaunch' },
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 55 },
    ...openCourier,
    { command: 'tapexact', text: onMyWay },
    { command: 'expectexact', text: pickedUp, seconds: 35 },
    { command: 'shot', name: `courier-pickup-${locale}` },
    { command: 'scrollto', text: locationToggle },
    { command: 'tapid', text: locationToggle },
    { command: 'systemtap', text: 'Allow While Using App' },
    // iOS may show this prompt immediately or on the first Home press.
    // Finish system consent and return to the app before checking its foreground sync.
    { command: 'home' },
    { command: 'systemtap', text: 'Change to Always Allow' },
    { command: 'activate' },
    { command: 'expectexact', text: stopSharing, seconds: 35 },
    { command: 'labelid', id: locationToggle, text: stopSharing },
    { command: 'exec', name: 'courier-foreground-fix' },
    { command: 'home' },
    { command: 'exec', name: 'courier-background-fix' },
    { command: 'activate' },
    { command: 'exec', name: 'courier-reconnect' },
    { command: 'scrollto', text: locationToggle },
    { command: 'tapid', text: locationToggle },
    { command: 'labelid', id: locationToggle, text: sharing },
    { command: 'exec', name: 'courier-stop-confirmed' },
    { command: 'scrollto', text: pickedUp },
    { command: 'tapexact', text: pickedUp },
    { command: 'expectexact', text: onMyWay, seconds: 35 },
    { command: 'tapexact', text: onMyWay },
    { command: 'expectexact', text: handedOver, seconds: 35 },
    ...handover,
    { command: 'tapexact', text: handedOver },
    { command: 'exec', name: 'courier-handoff' },
    { command: 'openurl', url: `tipami://track?code=${code}` },
    { command: 'expectid', text: 'native-track-scroll', seconds: 45 },
    { command: 'expectexact', text: copy.t('status.delivered'), seconds: 35 },
    { command: 'shot', name: `courier-delivered-${locale}` },
  ]

  return {
    steps,
    async consoleDiagnostics() {
      await afterFailure?.().catch(() => {})
      const foregroundRecorded = foregroundFix !== undefined
      const foregroundStoredRoutes = foregroundFix
        ? matchingFixRoutes.all(courierId, new Date(Math.floor(foregroundFix.timestamp)).toISOString(), foregroundFix.latitude, foregroundFix.longitude)
          .map(row => row.routeId === null ? 'unassigned' : row.routeId === routeId ? 'assigned' : 'other')
        : []
      return {
        relaunch,
        loginObserved: Boolean(acceptedLogin),
        sessionRestored,
        requests: accessRequests,
        stopRequests,
        stopAttempts,
        positionRequests,
        recordingChecks,
        simulatorCommands,
        stopChecks,
        foregroundRecorded,
        foregroundStoredRoutes,
        backgroundRecorded: Boolean(backgroundFix),
        backgroundDelayMs: foregroundFix && backgroundFix
          ? Math.floor(backgroundFix.timestamp) - Math.floor(foregroundFix.timestamp)
          : null,
        backgroundStoredOnRoute: backgroundFix ? stored(backgroundFix) : null,
      }
    },
    observeAccessRequest(path: string, method: string, headers: Headers) {
      const login = !relaunch && path === '/login' && method === 'POST'
      const restoredRead = relaunch && method === 'GET' && (path === '/api/me' || path === consolePath)
      if (!login && !restoredRead)
        return
      const bearer = headers.get('authorization')
      const started = performance.now()
      const request: typeof accessRequests[number] = {
        endpoint: login ? 'login' : path === '/api/me' ? 'viewer' : 'console',
        authorization: acceptedLogin && bearer === `Bearer ${acceptedLogin}` ? 'fixture' : bearer ? 'different' : 'missing',
        startedAt: Date.now(),
      }
      accessRequests.push(request)
      return (status: number | null, relayStatus?: 502 | 504) => {
        request.status = status
        request.elapsedMs = Math.round(performance.now() - started)
        if (relayStatus !== undefined)
          request.relayStatus = relayStatus
      }
    },
    observeStopRequest(path: string, method: string, headers: Headers) {
      const stop = method === 'POST' && /^\/api\/courier\/stops\/(\d+)\/(start|complete)$/.exec(path)
      if (!stop)
        return
      const bearer = headers.get('authorization')
      const started = performance.now()
      const request: typeof stopRequests[number] = {
        stopId: Number(stop[1]),
        action: stop[2]!,
        authorization: acceptedLogin && bearer === `Bearer ${acceptedLogin}` ? 'fixture' : bearer ? 'different' : 'missing',
        startedAt: Date.now(),
      }
      stopRequests.push(request)
      return (status: number | null) => {
        request.status = status
        request.elapsedMs = Math.round(performance.now() - started)
      }
    },
    observeStopTrace(headers: Headers) {
      const parsed = parseCourierStopTrace(headers.get(COURIER_STOP_TRACE_HEADER))
      if (parsed)
        stopAttempts.push({ ...parsed, observedAt: Date.now() })
    },
    refuse(path: string) {
      if (path !== pingsPath || !outage)
        return false
      failedUploads++
      positionRequests.push({ status: 503 })
      return true
    },
    positionsUnavailable(path: string, method: string) {
      if (path === pingsPath && method === 'POST')
        positionRequests.push({ status: null })
    },
    async observe(path: string, method: string, headers: Headers, response: Response) {
      if (path === pingsPath && method === 'POST') {
        const entry: typeof positionRequests[number] = { status: response.status }
        positionRequests.push(entry)
        if (response.ok) {
          const receipt = await response.clone().json().catch(() => null)
          entry.accepted = receipt?.data?.accepted
          entry.rejected = receipt?.data?.rejected
        }
      }
      if (!response.ok)
        return
      if (path === '/login' && method === 'POST' && !relaunch)
        acceptedLogin = (await response.clone().json()).access_token
      if (path === consolePath && relaunch && acceptedLogin)
        sessionRestored ||= headers.get('authorization') === `Bearer ${acceptedLogin}`
      if (!delivered && path === trackingPath && method === 'GET' && headers.get('accept-language') === locale) {
        const result = await response.clone().json()
        if (result.data.status === 'DELIVERED')
          delivered = true
      }
    },
    async checkpoint(name: string) {
      switch (name) {
        case 'courier-relaunch':
          relaunch = true
          break
        case 'courier-foreground-fix': {
          assert(sessionRestored, 'Courier restored the bearer from the installed app’s secure store after relaunch')
          const fix = await record('foreground')
          foregroundFix = fix
          await waitFor(() => stored(fix) === 1, 12_000, { label: 'Foreground position reached the active delivery route' })
          break
        }
        case 'courier-background-fix':
          assert(foregroundFix)
          outage = true
          backgroundFix = await record('background')
          assert.equal(stored(backgroundFix), 0, 'The background fix has not been uploaded during the outage')
          break
        case 'courier-reconnect': {
          assert(backgroundFix)
          const fix = backgroundFix
          await waitFor(() => failedUploads > 0, 12_000, { label: 'The foreground app tried to replay its offline position' })
          assert.equal(stored(fix), 0)
          outage = false
          await waitFor(() => stored(fix) === 1, 12_000, { label: 'The original background fix reached its delivery route exactly once' })
          break
        }
        case 'courier-stop-confirmed': {
          assert(backgroundFix)
          assert.equal(stored(backgroundFix), 1)
          const before = routeCount.get(routeId)!.count
          const initial = (await sample(stopped)).evidence
          stopChecks.push(initial)
          assert(recordingStopped(initial), 'The native recorder stopped before simulating a new position')
          await simctl(simulatorDeadline(), 'location', 'set', stopped.join(','))
          await Bun.sleep(5_000)
          const final = (await sample(stopped)).evidence
          stopChecks.push(final)
          assert(recordingStopped(final), 'A stopped recorder must not save the simulated position')
          assert.equal(routeCount.get(routeId)!.count, before, 'Stop sharing prevents new location uploads')
          confirmedStop = true
          break
        }
        case 'courier-handoff': {
          const order = database.query<{ status: string }, [string]>('SELECT status FROM orders WHERE tracking_token = ?')
          await waitFor(() => order.get(code)?.status === 'DELIVERED', 12_000, { label: 'Courier handoff completed the real order' })
          break
        }
        default:
          return false
      }
      return true
    },
    verify() {
      assert(sessionRestored, 'Restore the courier session after relaunch')
      assert(foregroundFix && backgroundFix, 'Record both foreground and background positions')
      assert(confirmedStop, 'Stop position uploads after disabling sharing')
      assert(delivered, `Read the assigned order’s delivered status in ${locale} through the buyer tracking endpoint`)
      assert.equal(stored(foregroundFix), 1)
      assert.equal(stored(backgroundFix), 1)
      return { locale, sessionRestored, foregroundFixes: 1, replayedBackgroundFixes: 1, failedUploads, confirmedStop, delivered, stopRequests }
    },
  }
}
