import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { HomeMenuRuntimeDiagnostic, HomeMenuStageTiming } from './ios-home-menu-diagnostics'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { readFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { generateXcodeProject, resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { prepareIosSimulatorDriver, serializeSimulatorSteps } from '@stacksjs/mobile/testing'
import mobile from '../../config/mobile'
import { NATIVE_REGIONS } from '../../resources/functions/native-api'
import { COURIER_STOP_TRACE_HEADER } from '../../resources/lib/native-courier-stop'
import { GROUP_RESUME_TRACE_HEADER } from '../../resources/lib/native-group-resume'
import { acceptanceLocales, slug as localizationPlace } from './android-checkout'
import { communityPlace } from './community-fixture'
import { prepareBuyerSessionJourney } from './ios-buyer-session'
import { prepareIosCommunity } from './ios-community'
import { prepareCourierJourney } from './ios-courier'
import { prepareIosGroupOrder } from './ios-group-order'
import {
  instrumentHomeMenuDiagnostics,
  parseHomeMenuAccessibility,
  parseHomeMenuRuntimeDiagnostic,
} from './ios-home-menu-diagnostics'
import type { IosLaunchDriverEvent } from './ios-launch-diagnostics'
import {
  buildIosLaunchDiagnosis,
  formatLaunchDiagnosisSummary,
  instrumentLaunchDiagnostics,
  iosLifecycleLogPredicate,
  parseLaunchDiagnostic,
} from './ios-launch-diagnostics'
import { openIosDestination } from './ios-navigation'
import { prepareIosLocalization } from './ios-localization'
import { prepareIosOfflineCatalog } from './ios-offline-catalog'
import { prepareIosOrderSupport } from './ios-order-support'
import { prepareTrackingJourney } from './native-tracking'

const [appPath, databasePath, artifactPath] = Bun.argv.slice(2)
assert(appPath && databasePath && artifactPath, 'Supply the simulator app, seeded database, and artifact directory')
const artifacts = resolve(artifactPath)
await mkdir(artifacts, { recursive: true })
const testResult = join(artifacts, 'discover.xcresult')

const origin = new URL(Bun.env.APP_URL || 'http://127.0.0.1:47227').origin
const requestedJourney = Bun.env.TIPAMI_IOS_TEST_JOURNEY ?? 'all'
assert(['all', 'buyer', 'community', 'courier', 'group-order', 'localization', 'offline', 'order-support'].includes(requestedJourney), 'Choose all, buyer, community, courier, group-order, localization, offline, or order-support for iOS acceptance')
const includesJourney = (journey: string) => requestedJourney === 'all' || requestedJourney === journey
const requestedLocale = Bun.env.TIPAMI_IOS_TEST_LOCALE
const language = acceptanceLocales.find(locale => locale === requestedLocale)
assert(!requestedLocale || (['localization', 'courier', 'offline'].includes(requestedJourney) && language), 'Choose en, de, or nl for a localization, courier, or offline run')
const region = NATIVE_REGIONS.find(region => region.slug === 'los-angeles')!
const query = new URLSearchParams({
  lat: String(region.latitude),
  lng: String(region.longitude),
  radius: String(region.radiusMeters),
  sort: 'distance',
  limit: '20',
  offset: '0',
})

interface SearchPage {
  data: { slug: string, name: string }[]
  total: number
}
async function catalog(query: URLSearchParams): Promise<SearchPage> {
  const response = await fetch(`${origin}/api/businesses?${query}`, { signal: AbortSignal.timeout(15_000) })
  assert.equal(response.status, 200)
  return response.json()
}

using database = new Database(resolve(databasePath), { readonly: true })
const lookup = database.query<{ partner: number }, [string]>('SELECT is_partner AS partner FROM businesses WHERE slug = ?')
const orderable = (page: SearchPage) => page.data.length > 0 && page.data.every(row => lookup.get(row.slug)?.partner === 1)
const count = (total: number) => `${total} ${total === 1 ? 'place' : 'places'}`
const tracking = includesJourney('buyer') ? await prepareTrackingJourney(database, origin) : undefined
const buyer = includesJourney('buyer') ? await prepareBuyerSessionJourney(database, origin) : undefined
const localization = includesJourney('localization') ? await prepareIosLocalization(database, origin, language ? [language] : acceptanceLocales) : undefined
const community = requestedJourney === 'community' ? await prepareIosCommunity(origin) : null
const groupOrder = requestedJourney === 'group-order' ? await prepareIosGroupOrder(origin) : undefined
const offline = requestedJourney === 'offline' ? prepareIosOfflineCatalog(language ? [language] : acceptanceLocales) : undefined
const orderSupport = requestedJourney === 'order-support' ? await prepareIosOrderSupport(origin) : undefined
let device: string | undefined
const courier = includesJourney('courier')
  ? prepareCourierJourney(database, () => device, mobile.ios.bundleId, language, requestedJourney === 'courier')
  : undefined
const traffic: { filtered: boolean, total: number, orderable: boolean }[] = []
const restaurantTrafficRoutes = new Map<string, string>()
const tracedRestaurant = community ? communityPlace : (localization || offline || groupOrder) ? localizationPlace : undefined
if (tracedRestaurant) {
  restaurantTrafficRoutes.set(`GET /api/businesses/${tracedRestaurant}`, 'restaurant')
  restaurantTrafficRoutes.set(`GET /api/businesses/${tracedRestaurant}/menu`, 'menu')
}
if (localization) {
  restaurantTrafficRoutes.set(`GET /api/businesses/${localizationPlace}/order-times`, 'order-times')
  restaurantTrafficRoutes.set(`GET /api/businesses/${localizationPlace}/promos`, 'promos')
  restaurantTrafficRoutes.set('GET /api/addresses', 'addresses')
  restaurantTrafficRoutes.set('POST /api/orders/quote', 'order-quote')
  restaurantTrafficRoutes.set('POST /api/orders', 'place-order')
}
if (orderSupport || community || groupOrder) {
  // Account loads both requests together. Probe a reset while the relay sees it,
  // before XCTest finishes searching for the sign-in fields.
  restaurantTrafficRoutes.set('GET /api/account', 'account')
  restaurantTrafficRoutes.set('GET /api/me', 'viewer')
}
if (orderSupport) {
  for (const [endpoint, label] of orderSupport.observedRoutes)
    restaurantTrafficRoutes.set(endpoint, label)
}
if (groupOrder || community) {
  restaurantTrafficRoutes.set('GET /api/businesses', 'discover')
}
if (localization || groupOrder || community) {
  restaurantTrafficRoutes.set('GET /api/csrf', 'guest-session')
}
if (tracking && buyer) {
  restaurantTrafficRoutes.set('GET /api/businesses', 'home-catalog')
  restaurantTrafficRoutes.set('GET /api/orders/mine', 'home-orders')
}
if (community) {
  restaurantTrafficRoutes.set(`GET /api/businesses/${communityPlace}/questions`, 'questions')
  restaurantTrafficRoutes.set('POST /login', 'sign-in')
  for (const [endpoint, label] of community.observedRoutes)
    restaurantTrafficRoutes.set(endpoint, label)
}
const restaurantTraffic: {
  route: string
  startedAt: number
  upstreamStatus?: number | null
  relayStatus?: 502 | 503 | 504
  upstreamMs?: number
  returnedMs?: number
}[] = []
const verified = new Set<string>()
const journeys: { name: string, steps: SimulatorStep[], verify: () => unknown, file?: string }[] = []
let catalogCounts: { all: number, filtered: number } | undefined
if (tracking && buyer) {
  const all = await catalog(query)
  query.set('partners_only', '1')
  const filtered = await catalog(query)
  const first = filtered.data[0]
  assert(first && filtered.total > 0 && filtered.total < all.total, 'The fixture must distinguish filtered and unfiltered results')
  assert(orderable(filtered), 'Every filtered result belongs to an orderable partner')
  catalogCounts = { all: all.total, filtered: filtered.total }
  const fromOrders: SimulatorStep[] = [
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'expectexact', text: 'You have not ordered anything yet.', seconds: 40 },
    { command: 'tapexact', text: 'Find somewhere to order from' },
    { command: 'expectid', text: 'native-discover-scroll', seconds: 45 },
    { command: 'expectexact', text: count(filtered.total), seconds: 40 },
    { command: 'expectexact', text: 'Reset filters', seconds: 25 },
    { command: 'expectexact', text: first.name, seconds: 30 },
  ]
  journeys.push({
    name: 'verify-discover',
    steps: [
      ...openIosDestination('Orders', true),
      ...fromOrders,
      { command: 'shot', name: 'cold-discover-filtered' },
      { command: 'tapexact', text: 'Reset filters' },
      { command: 'expectexact', text: count(all.total), seconds: 40 },
      ...openIosDestination('Orders', false),
      ...fromOrders,
      { command: 'shot', name: 'warm-discover-filtered' },
    ],
    verify() {
      const cold = traffic.findIndex(row => row.filtered && row.total === filtered.total && row.orderable)
      const reset = traffic.findIndex((row, index) => index > cold && !row.filtered && row.total === all.total)
      const warm = traffic.findIndex((row, index) => index > reset && row.filtered && row.total === filtered.total && row.orderable)
      assert(cold >= 0 && reset > cold && warm > reset, 'The device must request filtered, reset, and filtered results in that order')
      console.log(`iOS opened ${filtered.total} orderable places from Orders on both the first and retained Discover visit.`)
    },
  })
  journeys.push(
    { name: 'verify-tracking', steps: tracking.steps, verify: tracking.verify, file: 'tracking-stream.json' },
    { name: 'verify-buyer', steps: buyer.steps, verify: buyer.verify, file: 'buyer-session.json' },
  )
}
if (community)
  journeys.push({ name: 'verify-community', steps: community.steps, verify: community.verify, file: 'community.json' })
if (groupOrder)
  journeys.push({ name: 'verify-group-order', steps: groupOrder.steps, verify: groupOrder.verify, file: 'group-order.json' })
if (localization)
  journeys.push({ name: 'verify-localization', steps: localization.steps, verify: localization.verify, file: 'localized-orders.json' })
if (courier)
  journeys.push({ name: 'verify-courier', steps: courier.steps, verify: courier.verify, file: 'courier-journey.json' })
if (offline)
  journeys.push({ name: 'verify-offline', steps: offline.steps, verify: offline.verify, file: 'offline-catalog.json' })
if (orderSupport)
  journeys.push({ name: 'verify-order-support', steps: orderSupport.steps, verify: orderSupport.verify, file: 'order-support.json' })
assert(journeys.length > 0, 'The selected iOS acceptance suite must run at least one journey')
const script = serializeSimulatorSteps([
  { command: 'launch' },
  { command: 'expectid', text: 'native-home-scroll', seconds: 55 },
  ...journeys.flatMap(journey => [...journey.steps, { command: 'exec' as const, name: journey.name }]),
])

const upstreamTimeoutMs = 20_000
const transportOptions = {
  hostname: '127.0.0.1',
  port: 47229,
  // Keep pooled HTTP/1.1 connections alive past Bun's 10s default so iOS
  // URLSession does not send non-idempotent POST stop updates onto a socket
  // the test relay just closed (#206).
  idleTimeout: 90,
  async fetch(request: Request, server: Bun.Server<undefined>) {
    const incoming = new URL(request.url)
    if (courier?.refuse(incoming.pathname) || buyer?.refuse(incoming.pathname))
      return new Response(null, { status: 503 })
    const catalogAttempt = offline?.matchingRequest(incoming, request)
    if (catalogAttempt?.unavailable) {
      catalogAttempt.record(503)
      return new Response(null, { status: 503 })
    }
    const trackingStream = incoming.pathname === '/api/orders/tracking/events'
    // Bun's default idle timeout would close the test relay before the upstream deadline.
    if (!trackingStream)
      server.timeout(request, Math.ceil(upstreamTimeoutMs / 1000) + 1)
    const upstream = new URL(origin)
    upstream.pathname = incoming.pathname
    upstream.search = incoming.search
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    const finishAccessRequest = courier?.observeAccessRequest(incoming.pathname, request.method, headers)
    const finishStopRequest = courier?.observeStopRequest(incoming.pathname, request.method, headers)
    courier?.observeStopTrace(headers)
    headers.delete(COURIER_STOP_TRACE_HEADER)
    const startedAt = performance.now()
    const hostRead = groupOrder?.beginHostRead(incoming.pathname, request.method, startedAt, headers)
    headers.delete(GROUP_RESUME_TRACE_HEADER)
    const trackingRead = request.method === 'GET' && /^\/api\/orders\/track\/[^/]+$/.test(incoming.pathname)
    const receiptRead = request.method === 'GET' && incoming.pathname.startsWith('/api/orders/attempts/')
    const route = restaurantTrafficRoutes.get(`${request.method} ${incoming.pathname}`)
      ?? (hostRead ? 'host-basket' : undefined)
      ?? (localization && trackingRead ? 'order-tracking' : localization && receiptRead ? 'order-recovery' : undefined)
    const trace: typeof restaurantTraffic[number] | undefined = route ? { route, startedAt: Date.now() } : undefined
    if (trace)
      restaurantTraffic.push(trace)
    if (orderSupport?.refuse(incoming.pathname, request.method)) {
      if (trace) {
        trace.relayStatus = 503
        trace.returnedMs = Math.round(performance.now() - startedAt)
      }
      return new Response(null, { status: 503 })
    }
    let response: Response
    try {
      response = await fetch(upstream, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
        signal: trackingStream ? request.signal : AbortSignal.timeout(upstreamTimeoutMs),
      })
    }
    catch (error) {
      const status = error instanceof Error && error.name === 'TimeoutError' ? 504 : 502
      if (trace) {
        trace.upstreamStatus = null
        trace.upstreamMs = Math.round(performance.now() - startedAt)
        trace.relayStatus = status
      }
      finishAccessRequest?.(null, status)
      if (finishAccessRequest || trace)
        sampleApi('failure')
      finishStopRequest?.(null)
      courier?.positionsUnavailable(incoming.pathname, request.method)
      catalogAttempt?.record(status)
      console.warn(`iOS relay ${request.method} ${route ?? (trackingRead ? 'order-tracking' : 'other request')} failed upstream (${status})`)
      return new Response(null, { status })
    }
    if (trace) {
      trace.upstreamStatus = response.status
      trace.upstreamMs = Math.round(performance.now() - startedAt)
    }
    if ((finishAccessRequest || trace) && [502, 503, 504].includes(response.status))
      sampleApi('failure')
    catalogAttempt?.record(response.status)
    finishAccessRequest?.(response.status)
    finishStopRequest?.(response.status)
    const params = incoming.searchParams
    if (response.ok && request.method === 'GET' && incoming.pathname === '/api/businesses'
      && params.get('lat') === String(region.latitude) && params.get('lng') === String(region.longitude)
      && params.get('limit') === '20' && params.get('offset') === '0') {
      const result = await response.clone().json() as SearchPage
      traffic.push({ filtered: params.get('partners_only') === '1', total: result.total, orderable: orderable(result) })
    }
    await buyer?.observe(incoming.pathname, headers, response)
    await courier?.observe(incoming.pathname, request.method, headers, response)
    const interruptedPlacement = await localization?.observe(incoming.pathname, request.method, headers, response)
    await groupOrder?.observe(incoming.pathname, request.method, response, () => server.timeout(request, 90), hostRead)
    await orderSupport?.observe(incoming.pathname, request.method, response)
    const tracked = tracking ? await tracking.observe(incoming.pathname, headers, startedAt, response) : response
    const result = interruptedPlacement ?? tracked
    if (trace) {
      trace.returnedMs = Math.round(performance.now() - startedAt)
      if (interruptedPlacement)
        trace.relayStatus = 502
    }
    if (request.method === 'GET' && incoming.pathname === '/api/businesses') {
      // These journeys exercise new catalog responses and induced outages.
      // Keep the seeded catalog fixture out of the simulator's HTTP cache.
      const headers = new Headers(result.headers)
      headers.set('Cache-Control', 'no-store')
      return new Response(result.body, { status: result.status, statusText: result.statusText, headers })
    }
    return result
  },
}
let transport = offline ? undefined : Bun.serve(transportOptions)
interface ControllerTiming {
  receivedAt: number
  bodyReadMs?: number
  responseReadyMs?: number
  failedMs?: number
}
const scriptRequests: number[] = []
const execRequests: { name: string, receivedAt: number }[] = []
const launchEvents: IosLaunchDriverEvent[] = []
let journeyNoteCount = 0
const noteRequests: ControllerTiming[] = []
const screenshotRequests: (ControllerTiming & { name: string, savedMs?: number })[] = []
const eventLoopDelays: { observedAt: number, delayMs: number }[] = []
const heartbeatIntervalMs = 1_000
let lastHeartbeat = performance.now()
const heartbeat = setInterval(() => {
  const now = performance.now()
  const delayMs = Math.round(now - lastHeartbeat - heartbeatIntervalMs)
  if (delayMs >= 250)
    eventLoopDelays.push({ observedAt: Date.now(), delayMs })
  lastHeartbeat = now
}, heartbeatIntervalMs)
heartbeat.unref()

// Use the same unauthenticated viewer request on both hops so a relay failure
// can be compared with the direct API and storefront during the same run.
const probePort = Number(Bun.env.PORT_API)
const probeTargets = (courier || community || localization || orderSupport || groupOrder || offline) && ['127.0.0.1', 'localhost'].includes(new URL(origin).hostname)
  && Number.isInteger(probePort) && probePort > 0 && probePort <= 65535
  ? { api: `http://127.0.0.1:${probePort}/api/me`, storefront: `${origin}/api/me` }
  : undefined
const apiProbes: {
  hop: string
  trigger: 'failure' | 'complete'
  startedAt: number
  elapsedMs?: number
  status?: number
  failure?: 'deadline' | 'transport'
}[] = []
let pendingProbes: Promise<void> | undefined

function sampleApi(trigger: 'failure' | 'complete') {
  if (!probeTargets || pendingProbes)
    return
  pendingProbes = Promise.all(Object.entries(probeTargets).map(async ([hop, url]) => {
    const entry: typeof apiProbes[number] = { hop, trigger, startedAt: Date.now() }
    apiProbes.push(entry)
    const started = performance.now()
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3_000) })
      entry.status = response.status
      await response.arrayBuffer()
    }
    catch (error) {
      entry.failure = error instanceof Error && error.name === 'TimeoutError' ? 'deadline' : 'transport'
    }
    finally {
      entry.elapsedMs = Math.round(performance.now() - started)
    }
  })).then(() => { pendingProbes = undefined })
}

let lastHomeMenuDiagnostic: HomeMenuRuntimeDiagnostic | null = null
const homeMenuTimestamps = {
  homeVisibleAt: 0,
  menuTappedAt: 0,
  ordersVisibleAt: 0,
  ordersTappedAt: 0,
  ordersScreenAt: 0,
  discoverScreenAt: 0,
}
function observeHomeMenuNote(note: string) {
  const now = performance.now()
  if (note === 'PASS expectid native-home-scroll' && !homeMenuTimestamps.homeVisibleAt)
    homeMenuTimestamps.homeVisibleAt = now
  else if (note === 'tapid craft-search-dock-leading: ok' && !homeMenuTimestamps.menuTappedAt)
    homeMenuTimestamps.menuTappedAt = now
  else if (note === 'PASS expectexact Orders' && !homeMenuTimestamps.ordersVisibleAt)
    homeMenuTimestamps.ordersVisibleAt = now
  else if (note === 'tapexact Orders: ok' && !homeMenuTimestamps.ordersTappedAt)
    homeMenuTimestamps.ordersTappedAt = now
  else if (note === 'PASS expectid native-orders-scroll' && !homeMenuTimestamps.ordersScreenAt)
    homeMenuTimestamps.ordersScreenAt = now
  else if (note === 'PASS expectid native-discover-scroll' && !homeMenuTimestamps.discoverScreenAt)
    homeMenuTimestamps.discoverScreenAt = now
}
function homeMenuTiming(): HomeMenuStageTiming {
  const delta = (start: number, end: number) => (start && end ? Math.round(end - start) : null)
  return {
    homeToMenuTapMs: delta(homeMenuTimestamps.homeVisibleAt, homeMenuTimestamps.menuTappedAt),
    menuTapToOrdersVisibleMs: delta(homeMenuTimestamps.menuTappedAt, homeMenuTimestamps.ordersVisibleAt),
    ordersVisibleToTapMs: delta(homeMenuTimestamps.ordersVisibleAt, homeMenuTimestamps.ordersTappedAt),
    menuTapToOrdersTapMs: delta(homeMenuTimestamps.menuTappedAt, homeMenuTimestamps.ordersTappedAt),
    ordersTapToOrdersScreenMs: delta(homeMenuTimestamps.ordersTappedAt, homeMenuTimestamps.ordersScreenAt),
    ordersScreenToDiscoverMs: delta(homeMenuTimestamps.ordersScreenAt, homeMenuTimestamps.discoverScreenAt),
  }
}

const controller = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  // XCTest waits for simulator control and the matching application evidence.
  idleTimeout: 90,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/script') {
      scriptRequests.push(Date.now())
      return new Response(script)
    }
    if (url.pathname === '/note') {
      const start = performance.now()
      const timing: typeof noteRequests[number] = { receivedAt: Date.now() }
      noteRequests.push(timing)
      try {
        const note = (await request.text()).trim()
        timing.bodyReadMs = Math.round(performance.now() - start)
        const launchEvent = parseLaunchDiagnostic(note, timing.receivedAt)
        if (launchEvent)
          launchEvents.push(launchEvent)
        else
          journeyNoteCount++
        tracking?.note(note)
        if (tracking && buyer) {
          observeHomeMenuNote(note)
          const menuDiag = parseHomeMenuRuntimeDiagnostic(note)
          if (menuDiag)
            lastHomeMenuDiagnostic = menuDiag
        }
        // XCTest already prints each note. A second stdout write can block the acknowledgement.
        const response = new Response('ok')
        timing.responseReadyMs = Math.round(performance.now() - start)
        return response
      }
      catch (error) {
        timing.failedMs = Math.round(performance.now() - start)
        throw error
      }
    }
    if (url.pathname === '/exec') {
      const name = url.searchParams.get('name') ?? ''
      execRequests.push({ name, receivedAt: Date.now() })
      try {
        if (name === 'connect-catalog' && offline) {
          assert(!transport)
          offline.beginColdRecovery()
          transport = Bun.serve(transportOptions)
          return new Response('ok')
        }
        const journey = journeys.find(entry => entry.name === name)
        if (journey) {
          assert(!verified.has(name), 'Each journey must be verified once')
          const evidence = await journey.verify()
          if (journey.file)
            await Bun.write(join(artifacts, journey.file), JSON.stringify(evidence, null, 2))
          verified.add(name)
          return new Response('ok')
        }
        if (community && name === 'community-question-removed') {
          const withdrawals = restaurantTraffic.filter(entry => entry.route === 'withdraw-question')
          assert.deepEqual(withdrawals.map(entry => entry.upstreamStatus), [200], 'One question withdrawal completed before leaving the restaurant')
          return new Response('ok')
        }
        if (await buyer?.exec(name) || await courier?.checkpoint(name) || await offline?.checkpoint(name) || await groupOrder?.checkpoint(name))
          return new Response('ok')
      }
      catch (error) {
        console.error(name, error)
        return new Response('Simulator checkpoint failed', { status: 500 })
      }
    }
    if (url.pathname === '/save') {
      const name = url.searchParams.get('name') ?? ''
      if (name === 'failed-assertion-tree.txt') {
        const tree = await request.text()
        await Bun.write(join(artifacts, name), tree)
        if (tracking && buyer) {
          await Bun.write(join(artifacts, 'home-menu-diagnostics.json'), JSON.stringify({
            hierarchy: parseHomeMenuAccessibility(tree, 'Orders'),
            runtimeProbe: lastHomeMenuDiagnostic,
            timing: homeMenuTiming(),
          }, null, 2))
        }
        return new Response('ok')
      }
      if (!/^[\w-]+\.png$/.test(name))
        return new Response('Invalid screenshot name', { status: 400 })
      const start = performance.now()
      const timing: typeof screenshotRequests[number] = { name, receivedAt: Date.now() }
      screenshotRequests.push(timing)
      try {
        const image = await request.arrayBuffer()
        timing.bodyReadMs = Math.round(performance.now() - start)
        await Bun.write(join(artifacts, name), image)
        timing.savedMs = Math.round(performance.now() - start)
        await buyer?.checkpoint(name)
        const response = new Response('ok')
        timing.responseReadyMs = Math.round(performance.now() - start)
        return response
      }
      catch (error) {
        timing.failedMs = Math.round(performance.now() - start)
        throw error
      }
    }
    return new Response('Not found', { status: 404 })
  },
})

async function run(args: string[], timeout = 600_000) {
  const child = Bun.spawn(args, { stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(timeout) })
  assert.equal(await child.exited, 0, `${args.slice(0, 3).join(' ')} failed`)
}

async function captureFailedRun(simulator: string, failedAtMs: number) {
  const bundleId = mobile.ios.bundleId
  // Keep launch and idle evidence even when XCTest fails before a driver assertion.
  const predicate = iosLifecycleLogPredicate(bundleId)

  async function collect(file: string, args: string[]) {
    const child = Bun.spawn(args, {
      stdout: Bun.file(join(artifacts, file)),
      stderr: 'inherit',
      signal: AbortSignal.timeout(30_000),
    })
    assert.equal(await child.exited, 0, `Could not collect ${file}`)
  }

  const attempts = await Promise.allSettled([
    run(['xcrun', 'simctl', 'io', simulator, 'screenshot', join(artifacts, 'failed-simulator-screen.png')], 15_000),
    collect('ios-simulator-lifecycle.log', ['xcrun', 'simctl', 'spawn', simulator, 'log', 'show', '--last', '15m', '--style', 'compact', '--info', '--predicate', predicate]),
    collect('ios-test-summary.json', ['xcrun', 'xcresulttool', 'get', 'test-results', 'summary', '--path', testResult]),
  ])
  for (const attempt of attempts) {
    if (attempt.status === 'rejected')
      console.error('iOS diagnostics incomplete', attempt.reason)
  }

  const [lifecycleLogText, testSummaryJsonText] = await Promise.all([
    readFile(join(artifacts, 'ios-simulator-lifecycle.log'), 'utf8').catch(() => ''),
    readFile(join(artifacts, 'ios-test-summary.json'), 'utf8').catch(() => ''),
  ])
  const diagnosis = buildIosLaunchDiagnosis({
    journey: requestedJourney,
    bundleId,
    scriptRequestedAtMs: scriptRequests,
    launchEvents,
    noteRequestCount: noteRequests.length,
    journeyNoteCount,
    screenshotRequestCount: screenshotRequests.length,
    execCheckpoints: execRequests,
    verifiedJourneys: [...verified],
    eventLoopDelays,
    lifecycleLogText,
    testSummaryJsonText,
    failedAtMs,
  })
  await Bun.write(join(artifacts, 'ios-launch-diagnosis.json'), JSON.stringify(diagnosis, null, 2))
  console.error(formatLaunchDiagnosisSummary(diagnosis))
}

try {
  const available = Bun.spawnSync(['xcrun', 'simctl', 'list', '-j', 'devices', 'available'])
  assert.equal(available.exitCode, 0, available.stderr.toString())
  const { devices } = JSON.parse(available.stdout.toString()) as {
    devices: Record<string, { udid: string, name: string, isAvailable: boolean }[]>
  }
  const selection = Bun.env.TIPAMI_IOS_TEST_DEVICE
  device = Object.entries(devices).filter(([runtime]) => runtime.includes('.iOS-')).reverse()
    .flatMap(([, entries]) => entries)
    .find(entry => entry.isAvailable && (selection ? entry.udid === selection : entry.name.startsWith('iPhone')))?.udid
  assert(device, 'The macOS runner needs an available iPhone simulator')
  const { output, projectName } = prepareIosSimulatorDriver({
    ...mobile.ios,
    simulator: { output: join(artifacts, 'driver'), controlUrl: controller.url.origin },
  })
  instrumentLaunchDiagnostics(join(output, 'UITests', 'DriverTests.swift'))
  if (tracking && buyer)
    instrumentHomeMenuDiagnostics(join(output, 'UITests', 'DriverTests.swift'))
  generateXcodeProject(await resolveXcodegen(process.cwd()), output)
  const driverArguments = [
    '-project', join(output, projectName + '.xcodeproj'),
    '-scheme', projectName, '-destination', `id=${device}`,
    '-derivedDataPath', join(artifacts, 'driver-build'),
    'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-', 'ONLY_ACTIVE_ARCH=YES',
  ]
  await run(['xcodebuild', 'build-for-testing', ...driverArguments])
  await run(['xcrun', 'simctl', 'boot', device])
  await run(['xcrun', 'simctl', 'bootstatus', device, '-b'])
  await run(['xcrun', 'simctl', 'install', device, resolve(appPath)])
  // Xcode limits the test itself. The process deadline also covers its simulator runner starting.
  await run([
    'xcodebuild', 'test-without-building', ...driverArguments,
    '-parallel-testing-enabled', 'NO',
    '-resultBundlePath', testResult,
    '-test-timeouts-enabled', 'YES', '-maximum-test-execution-time-allowance', '540',
  ], 1_200_000)
  assert.deepEqual([...verified], journeys.map(journey => journey.name), 'Verify every installed iOS journey in order')
  sampleApi('complete')
}
catch (error) {
  const failedAtMs = Date.now()
  sampleApi('failure')
  if (offline)
    await Bun.write(join(artifacts, 'offline-catalog.json'), JSON.stringify(offline.evidence, null, 2))
  if (device)
    await captureFailedRun(device, failedAtMs)
  throw error
}
finally {
  clearInterval(heartbeat)
  await pendingProbes
  if (offline)
    await Bun.write(join(artifacts, 'restaurant-menu-recovery.json'), JSON.stringify(offline.menuEvidence, null, 2))
  if (courier)
    await Bun.write(join(artifacts, 'courier-console-requests.json'), JSON.stringify(await courier.consoleDiagnostics(), null, 2))
  await Bun.write(join(artifacts, 'ios-controller-timing.json'), JSON.stringify({
    journey: requestedJourney,
    scriptRequests,
    execRequests,
    launchEvents,
    journeyNoteCount,
    noteRequests,
    screenshotRequests,
    eventLoopDelays,
    apiProbes,
  }, null, 2))
  await Bun.write(join(artifacts, 'discover-requests.json'), JSON.stringify({
    ...catalogCounts, traffic, verified: [...verified],
    ...(orderSupport || groupOrder ? { accountTraffic: restaurantTraffic } : {}),
    ...(tracking && buyer ? { homeTraffic: restaurantTraffic, homeMenu: homeMenuTiming() } : {}),
    ...(offline ? { restaurantTraffic } : {}),
    ...(groupOrder ? { hostResume: groupOrder.resumeTiming() } : {}),
    ...(community ? { communityTraffic: restaurantTraffic } : {}),
    ...(localization ? { localizationTraffic: restaurantTraffic } : {}),
  }, null, 2))
  buyer?.close()
  groupOrder?.close()
  controller.stop(true)
  transport?.stop(true)
  if (device)
    await Bun.spawn(['xcrun', 'simctl', 'shutdown', device], { signal: AbortSignal.timeout(20_000) }).exited
}
