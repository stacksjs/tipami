import type { Cdp } from '@stacksjs/testing/browser'
import type { BoardOrder, MerchantBoard } from '../../app/Actions/Merchant/board'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { connect, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { createNativeApi, nativeMoney } from '../../resources/functions/native-api'
import { buyerSchedule, confirmation, dish, restaurant, reviewBuyerCheckout, slug } from './android-checkout'
import { packageName, startAndroidDevice } from './android-device'
import { androidActivityFinishReason, androidChromeActivity, chromeCheckoutSurface, chromeExitReasons, chromePackage, chromePackageSnapshot, chromePageKind, chromeProcessKills, chromeProcessTimeline, isChromeSetupPrompt, redactCheckoutAlert, verifyNativePaymentReturn } from './android-payment-diagnostics'
import { guestTotal } from './group-order-fixture'
import { createHostedGroup, groupFundingCard, waitForGroupSettlement } from './hosted-group'

const [apk, artifactsDirectory, method = 'card', returnMode = 'retained'] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && artifactsDirectory && sdk, 'Supply the hosted APK, artifact directory, and Android SDK')
assert(method === 'card' || method === 'ideal', 'Use card or ideal for the hosted checkout')
assert(returnMode === 'retained' || returnMode === 'restart', 'Use retained or restart for the native payment return')
const journey = Bun.env.TIPAMI_ANDROID_PAYMENT_JOURNEY ?? 'checkout'
assert(journey === 'checkout' || (journey === 'group' && method === 'card'), 'Choose checkout or group with card')
const artifacts = resolve(artifactsDirectory)

const origin = 'https://tipami.org'
const total = 1_103
const amount = nativeMoney(total, '€', 'en')
const note = `Android ${method} checkout QA ${crypto.randomUUID().slice(0, 8)}`
const schedule = await buyerSchedule(origin)
const notice = await fetch(`${origin}/api/payment/notice`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
assert.equal(notice.status, 200)
assert.equal((await notice.json()).data?.sandbox, true, 'This journey must run against the hosted Stripe sandbox')

const storage = new Map<string, string>()
const merchant = createNativeApi({
  crypto: { randomUUID: async () => crypto.randomUUID() },
  secureStorage: {
    get: key => storage.get(key),
    set: (key, value) => { storage.set(key, value) },
    setIfAbsent(key, value) {
      if (storage.has(key))
        return false
      storage.set(key, value)
      return true
    },
  },
}, origin)
const login = await merchant.send('/login', 'POST', { email: 'laterne@tipami.test', password: DEMO_PASSWORD })
assert(login.ok && typeof login.body?.access_token === 'string', 'The demo kitchen can sign in')
await merchant.saveToken(login.body.access_token)

async function fixtureOrder(): Promise<BoardOrder | undefined> {
  const response = await merchant.send(`/api/merchant/${slug}/board`)
  assert.equal(response.status, 200, 'The demo kitchen can open its own board')
  const board: MerchantBoard = response.body.data
  assert.equal(board.business.slug, slug)
  const orders = [...board.active, ...board.completed].filter(order => order.note === note)
  assert(orders.length <= 1, 'The kitchen has at most one order for this journey')
  return orders[0]
}

assert.equal(await fixtureOrder(), undefined, 'This acceptance order does not already exist')
const group = journey === 'group' ? await createHostedGroup(origin, schedule.slot, note) : undefined
const imageArch = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64'
const device = await startAndroidDevice(sdk, artifacts, `system-images;android-35;google_apis_playstore;${imageArch}`)
let chromeLaunchAt: number | undefined
let browserOpenedAt: number | undefined
let returnTappedAt: number | undefined
let appStoppedAt: number | undefined
let chromeDebuggerPort: number | undefined
let inspectChromeTargets: (() => Promise<Target[]>) | undefined
const chrome = {
  journey,
  method,
  stage: 'chrome-startup',
  version: undefined as string | undefined,
  packageAtLaunch: undefined as ReturnType<typeof chromePackageSnapshot> | undefined,
  preflight: undefined as { atExpectedOrigin: boolean, statuses: Array<number | null> } | undefined,
  preflightDocuments: [] as string[],
  preflightFailures: [] as Array<{ path: string, reason: string }>,
  targets: [] as Array<{ at: number, pages: string[] | null, debugger: 'available' | 'timeout' | 'unreachable' | 'invalid-response' | number }>,
  debuggerTransport: [] as Array<{
    stage: 'preflight' | 'before-pay' | 'failure'
    at: number
    chromePids?: number[]
    adbForwardPresent?: boolean
    deviceSocketListening?: boolean
  }>,
  stripeNavigations: [] as Array<{ at: number, destination: 'stripe-payment-redirect' | 'stripe-page', redirectStatus?: number }>,
  changePages: [] as Array<Omit<ChangePaymentPage, 'attempt' | 'changeId'> & { stage: string }>,
  failureScreen: undefined as {
    tipamiVisible: boolean, chromeVisible: boolean, androidErrorDialog: boolean,
  } & ReturnType<typeof chromeCheckoutSurface> | undefined,
}

async function recordChromeTransport(stage: 'preflight' | 'before-pay' | 'failure') {
  if (chromeDebuggerPort === undefined)
    return
  const at = Date.now()
  const [processes, forwards, sockets] = await Promise.allSettled([
    device.adb('shell', `pidof ${chromePackage} || test "$?" -eq 1`),
    device.adb('forward', '--list'),
    device.adb('shell', `grep -F ' @chrome_devtools_remote' /proc/net/unix || test "$?" -eq 1`),
  ])
  chrome.debuggerTransport.push({
    stage,
    at,
    chromePids: processes.status === 'fulfilled' ? (processes.value.match(/\b\d+\b/g) ?? []).map(Number) : undefined,
    adbForwardPresent: forwards.status === 'fulfilled'
      ? forwards.value.split('\n').some(line => line.trim().endsWith(` tcp:${chromeDebuggerPort} localabstract:chrome_devtools_remote`))
      : undefined,
    deviceSocketListening: sockets.status === 'fulfilled'
      ? sockets.value.split('\n').some(line => /\b00010000\s+0001\s+01\s+\d+\s+@chrome_devtools_remote\s*$/.test(line))
      : undefined,
  })
}

async function readChromePackage() {
  const details = await device.adb('shell', 'dumpsys', 'package', chromePackage).catch(() => '')
  return chromePackageSnapshot(details)
}

async function recordChromeDiagnostics() {
  const packageAtExit = await readChromePackage()
  const exits = await device.adb('shell', 'dumpsys', 'activity', 'exit-info', chromePackage).catch(() => undefined)
  await Bun.write(resolve(artifacts, 'payment-chrome.json'),
    JSON.stringify({ ...chrome, packageAtExit, exits: exits === undefined ? undefined : chromeExitReasons(exits) }, null, 2))
}

async function recordPaymentHandoff() {
  if (chromeLaunchAt === undefined)
    return

  const events = await device.adb('logcat', '-d', '-b', 'events', '-b', 'system', '-b', 'main', '-v', 'epoch', '-s',
    'wm_new_intent', 'wm_create_activity', 'wm_on_create_called', 'wm_on_paused_called', 'wm_on_resume_called', 'wm_on_stop_called',
    'wm_finish_activity', 'am_crash', 'am_proc_start', 'am_proc_died', 'am_kill', 'lmkd', 'lowmemorykiller')
  const activities = []
  for (const line of events.split('\n')) {
    const match = line.match(/^[ \t]*(\d+\.\d+)\s+.*?\b((?:wm|am)_\w+)\s*:\s*(.*)$/)
    if (!match)
      continue

    const [, timestamp, event, detail = ''] = match
    const at = Math.round(Number(timestamp) * 1000)
    const isChrome = detail.includes(chromePackage) || detail.includes('org.chromium.chrome.')
    const app = detail.includes(packageName) ? 'tipami' : isChrome ? 'chrome' : null
    if (app && browserOpenedAt !== undefined && at >= browserOpenedAt && event !== 'am_proc_start') {
      // Android's process death event begins with user ID, then process ID.
      const pid = event === 'am_proc_died' ? /^\[\d+,(\d+),/.exec(detail)?.[1] : undefined
      const finishReason = event === 'wm_finish_activity' ? androidActivityFinishReason(detail) : undefined
      const chromeActivity = app === 'chrome' ? androidChromeActivity(detail) : undefined
      activities.push({ at, event, app, ...(pid ? { pid: Number(pid) } : {}), chromeActivity, finishReason, paymentReturn: detail.includes('tipami://payment-return') })
    }
  }

  // Keep the activity names and timing without exporting raw intents or URLs.
  const chromeKills = chromeProcessKills(events, chromeLaunchAt)
  const chromeProcesses = chromeProcessTimeline(events, chromeLaunchAt)
  await Bun.write(resolve(artifacts, 'payment-handoff.json'), JSON.stringify({ chromeLaunchAt, browserOpenedAt, appStoppedAt, returnTappedAt, activities, chromeKills, chromeProcesses }, null, 2))
}

interface Target {
  id: string
  targetId: string
  type: string
  url: string
}

interface ChangePaymentPage {
  attempt: string | null
  changeId: string | null
  hasAttempt: boolean
  hasFragment: boolean
  visibility: string
  testModeLabel: boolean
  hasPaymentPanel: boolean
  hasCardFrame: boolean
  grant: 'missing' | 'invalid' | 'different_order' | 'missing_change' | 'matched'
}

async function read<T>(page: Cdp, expression: string): Promise<T> {
  const result = await page.send('Runtime.evaluate', { expression, returnByValue: true })
  assert(!result.exceptionDetails, 'The browser could evaluate the checkout control')
  return result.result.value as T
}

function viewportHeight(page: Cdp) {
  return read<number>(page, 'Math.round(visualViewport.height)')
}

async function fillCard(frame: Cdp, number: string) {
  const expiry = `12${String(new Date().getUTCFullYear() + 3).slice(-2)}`
  const country = await read<string>(frame, 'document.querySelector(\'select[name="country"]\')?.value || "DE"')
  const fields = { number, expiry, cvc: '123', postalCode: country === 'DE' ? '42103' : '10001' }

  for (const [name, value] of Object.entries(fields)) {
    const selector = JSON.stringify(`input[name="${name}"]`)
    const focused = await read<boolean>(frame, `(() => {
      const field = document.querySelector(${selector})
      if (!field) return false
      field.focus()
      field.select()
      return true
    })()`)
    if (!focused) {
      assert.equal(name, 'postalCode', 'Stripe shows all required card fields')
      continue
    }
    // Clear the previous card through keyboard input so Stripe sees the edit before new digits arrive.
    for (const type of ['rawKeyDown', 'keyUp']) {
      await frame.send('Input.dispatchKeyEvent', {
        type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
      })
    }
    for (const character of value)
      await frame.send('Input.insertText', { text: character })
    const populated = await read<boolean>(frame,
      `document.querySelector(${selector}).value.replaceAll(/[^0-9]/g, '') === ${JSON.stringify(value)}`)
    assert(populated, `Stripe accepted the synthetic ${name} input`)
  }
}

let submitted = false
let orderId: number | undefined
let confirmedPayment = false
let guestReceiptVerified = false
try {
  assert.match(await device.adb('shell', 'pm', 'path', chromePackage), /^package:/)
  chrome.packageAtLaunch = await readChromePackage()
  chrome.version = chrome.packageAtLaunch.version
  chromeLaunchAt = Date.now()
  await device.adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW',
    '-d', `${origin}/api/payment/notice`, '-p', chromePackage)
  const port = Number(await device.adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote'))
  assert(Number.isInteger(port) && port > 0, 'Android forwarded its Chrome debugger')
  chromeDebuggerPort = port
  const targets = async (): Promise<Target[]> => {
    let tabs: Target[] | null = null
    let debuggerState: typeof chrome.targets[number]['debugger'] = 'invalid-response'
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })
      if (response.ok) {
        const result: unknown = await response.json().catch(() => null)
        if (Array.isArray(result)) {
          tabs = result
          debuggerState = 'available'
        }
      }
      else {
        debuggerState = response.status
      }
    }
    catch (error) {
      debuggerState = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable'
    }
    const pages = tabs?.filter(tab => tab.type === 'page').map(tab => chromePageKind(tab.url, origin)).sort() ?? null
    const previous = chrome.targets.at(-1)
    if (debuggerState !== previous?.debugger || JSON.stringify(pages) !== JSON.stringify(previous?.pages))
      chrome.targets.push({ at: Date.now(), pages, debugger: debuggerState })
    return tabs ?? []
  }
  inspectChromeTargets = targets
  const attach = (id: string) => connect(`ws://127.0.0.1:${port}/devtools/page/${id}`, { connectTimeoutMs: 4_000 })

  async function stripeFrame(page: Cdp, contains: string, label: string) {
    return await waitFor(async () => {
      const { targetInfos } = await page.send('Target.getTargets')
      for (const target of targetInfos as Target[]) {
        if (target.type !== 'iframe' || !URL.canParse(target.url) || new URL(target.url).origin !== 'https://js.stripe.com')
          continue
        const child = await attach(target.targetId).catch(() => undefined)
        if (!child)
          continue
        if (await read(child, contains).catch(() => false))
          return child
        child.disconnect()
      }
    }, 35_000, { label })
  }

  const pay = 'section[data-payment-order] button.storefront-cta:not([disabled])'
  const paidInTestMode = `/paid, in test mode/i.test(document.querySelector('section[data-payment-order] [role="status"]')?.textContent || '')`
  const cardField = `Boolean(document.querySelector('input[name="number"]'))`
  const returnLabel = 'Return to Tipami'
  const receiptAction = group ? 'native-share-receipt' : 'native-checkout-track-order'

  const guestReceipt = group
    ? (scroll?: 'down') => device.visible('Paid · ' + group.shareUuid.slice(0, 8), scroll, false, undefined,
        node => node.package === packageName && node['resource-id'] === receiptAction, 'native-place-scroll')
    : undefined

  async function returnFromPayment(destination: 'receipt' | 'tracking'): Promise<number | undefined> {
    // The confirmation page opens Tipami automatically when Chrome allows
    // the navigation. Some browser builds leave the manual link on screen.
    const nativeTarget = destination === 'receipt' ? receiptAction : 'native-track-scroll'
    const label = new RegExp(`^(?:${returnLabel}|${nativeTarget})$`)
    // Chrome can return automatically while we wait. Never swipe past the
    // receipt on the newly opened restaurant while looking for a browser link.
    const target = await device.visible(label, 'down', true, undefined, (node) => {
      if (node.package === chromePackage)
        return node.text === returnLabel || node['content-desc'] === returnLabel
      return node.package === packageName && node['resource-id'] === nativeTarget
    }, group ? { package: chromePackage } : undefined)
    if (target.package !== chromePackage)
      return
    const tappedAt = Date.now()
    await device.tapNode(target)
    return tappedAt
  }

  function visiblePayButton(page: Cdp) {
    return device.visible('Pay in test mode', 'down', true, 0.06, () => read<boolean>(page, `(() => {
      const button = document.querySelector(${JSON.stringify(pay)})
      if (!button || !visualViewport) return false
      const rect = button.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      return x >= visualViewport.offsetLeft && x < visualViewport.offsetLeft + visualViewport.width
        && y >= visualViewport.offsetTop && y < visualViewport.offsetTop + visualViewport.height
        && button.contains(document.elementFromPoint(x, y))
    })()`))
  }

  async function changePayment(previousAttempt?: string) {
    return await waitFor(async () => {
      for (const target of await targets()) {
        if (target.type !== 'page' || !URL.canParse(target.url))
          continue
        const url = new URL(target.url)
        if (url.origin !== origin || url.pathname !== '/payment/native')
          continue
        const tab = await attach(target.id).catch(() => undefined)
        if (!tab)
          continue
        // The payment page adds the attempt with history.replaceState, so read its current URL in the tab.
        // Leave the payment token in the browser.
        const page = await read<ChangePaymentPage>(tab, `(() => {
          const url = new URL(location.href)
          const attempt = url.searchParams.get('attempt')
          const panel = document.querySelector('section[data-payment-order]')
          const state = {
            attempt,
            changeId: null,
            hasAttempt: /^[a-f0-9]{32}$/.test(attempt || ''),
            hasFragment: Boolean(url.hash),
            visibility: document.visibilityState,
            testModeLabel: Boolean(document.body?.innerText.includes('Stripe test mode')),
            hasPaymentPanel: Boolean(panel),
            hasCardFrame: Boolean(panel?.querySelector('[data-card-element] iframe')),
            grant: 'missing',
          }
          try {
            const attempts = JSON.parse(sessionStorage.getItem('tipami.native-payment-attempts') || '{}')
            const encoded = attempts[attempt]?.token?.split('.')[0]
            if (!encoded) return state
            const grant = JSON.parse(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')))
            if (grant.orderId !== ${orderId}) state.grant = 'different_order'
            else if (!/^[0-9a-f-]{36}$/.test(grant.changeId)) state.grant = 'missing_change'
            else {
              state.grant = 'matched'
              state.changeId = grant.changeId
            }
          } catch {
            state.grant = 'invalid'
          }
          return state
        })()`).catch(() => null)
        if (page) {
          const { attempt, changeId, ...state } = page
          const observation = { ...state, stage: chrome.stage }
          if (JSON.stringify(observation) !== JSON.stringify(chrome.changePages.at(-1)))
            chrome.changePages.push(observation)
          if (attempt && attempt !== previousAttempt && page.hasAttempt && page.visibility === 'visible' && page.testModeLabel && changeId)
            return { tab, attempt, changeId }
        }
        tab.disconnect()
      }
    }, 35_000, { label: 'Chrome opened the sandbox payment page for this order change' })
  }

  const browser = await waitFor(async () => {
    const pages = await targets()
    const notice = pages.find(page => page.type === 'page' && page.url === `${origin}/api/payment/notice`)
    if (notice)
      return notice
    const prompt = (await device.uiNodes()).find(node => node.package === chromePackage
      && isChromeSetupPrompt(node.text ?? '') && node.enabled === 'true')
    if (prompt)
      await device.tapNode(prompt)
    return undefined
  }, 90_000, { label: 'Chrome completed first-run setup and opened the hosted site' })
  chrome.stage = 'chrome-network-preflight'
  const preflight = await attach(browser.id)
  try {
    const paths = ['/api/payment/notice', `/api/businesses/${slug}`, `/api/businesses/${slug}/menu`]
    const requests = new Map<string, string>()
    preflight.on('Network.requestWillBeSent', ({ requestId, request }) => {
      const path = paths.find(path => request.url === origin + path)
      if (path)
        requests.set(requestId, path)
    })
    preflight.on('Network.loadingFailed', ({ requestId, errorText }) => {
      const path = requests.get(requestId)
      if (path)
        chrome.preflightFailures.push({ path, reason: /^net::ERR_[A-Z0-9_]+$/.test(errorText) ? errorText : 'network-error' })
    })
    await preflight.send('Network.enable')
    await waitFor(async () => {
      try {
        const page = await read<{ url: string, origin: string, readyState: string }>(preflight,
          '({ url: location.href, origin: location.origin, readyState: document.readyState })')
        const kind = chromePageKind(page.url, origin)
        const state = `${kind}:${page.readyState}`
        if (state !== chrome.preflightDocuments.at(-1))
          chrome.preflightDocuments.push(state)
        // The target can advertise the requested URL while the initial document is still active.
        return kind === 'sandbox-preflight' && page.origin === origin && page.readyState === 'complete'
      }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'Cannot find default execution context')
          throw error
        return false
      }
    }, 35_000, { label: 'Chrome committed and loaded the hosted payment notice' })
    chrome.preflight = await preflight.evaluate(`(async () => ({
      atExpectedOrigin: location.origin === ${JSON.stringify(origin)},
      statuses: await Promise.all(${JSON.stringify(paths)}.map(async path => {
        try { return (await fetch(path, { signal: AbortSignal.timeout(15_000) })).status }
        catch { return null }
      })),
    }))()`)
    assert.deepEqual(chrome.preflight, { atExpectedOrigin: true, statuses: [200, 200, 200] },
      'Android Chrome can reach the payment notice, restaurant and menu')
    await recordChromeTransport('preflight')
    console.log('Android Chrome read the hosted payment notice, restaurant and menu.')
  }
  finally {
    preflight.disconnect()
  }

  chrome.stage = 'native-checkout'
  await device.adb('install', apk)
  if (group) {
    await device.open('places/' + slug + '?group=' + group.code)
    await device.visible('Join the group order')
    await device.enterText('native-group-name', group.guest)
    await device.press('native-group-submit')
    await device.visible('Adding as ' + group.guest, 'down', false, undefined, undefined, 'native-place-scroll')
    await device.press('native-menu-item-action-' + group.productId, 'down', 'native-place-scroll')
    await device.press('native-dish-add-cta')
    await group.verify('lock-group')
    await device.visible(guestTotal, 'up', false, undefined, undefined, 'native-place-scroll')
  }
  else {
    await reviewBuyerCheckout(device, 'delivery', schedule, note)
    await device.visible(`Total · ${amount}`, 'down')
    console.log(`Submitting sandbox fixture with note "${note}".`)
    submitted = true
    await device.press('native-place-order', 'down')
    await device.press('native-place-confirm', 'down')
    await device.visible('Payment due')
    await device.visible(amount)

    const order = await waitFor(fixtureOrder, 25_000, { label: 'The scheduled delivery appears in the demo kitchen' })
    orderId = order.id
    assert(order.awaitingPayment && order.status === 'PENDING' && order.orderType === 'DELIVERY' && order.canCancel)
    assert.equal(order.totalCents, total)
    assert.equal(Date.parse(order.scheduledFor ?? ''), Date.parse(schedule.slot))
    assert.deepEqual(order.items.map(({ name, quantity }) => ({ name, quantity })), [{ name: dish, quantity: 1 }])
    console.log(`Android placed one scheduled delivery, order ${orderId}, for ${amount}. The kitchen is waiting for payment.`)
  }

  chrome.stage = 'browser-handoff'
  await targets()
  await recordChromeTransport('before-pay')
  browserOpenedAt = Date.now()
  if (group)
    await device.press('native-share-pay', 'down', 'native-place-scroll')
  else
    await device.press('native-pay-order')
  const target = await waitFor(async () => (await targets()).find((tab) => {
    if (tab.type !== 'page' || !URL.canParse(tab.url))
      return false
    const url = new URL(tab.url)
    return url.origin === origin && url.pathname === '/payment/native'
  }), 35_000, { label: 'Pay securely opened the hosted checkout in Android Chrome' })
  if (returnMode === 'restart') {
    // Model Android reclaiming the background process while Chrome keeps the checkout.
    assert.match(await device.adb('shell', 'pidof', packageName), /^\d+$/, 'Tipami was running before payment')
    await waitFor(async () => {
      await device.adb('shell', 'am', 'kill', packageName)
      return !(await device.adb('shell', `pidof ${packageName} || true`))
    }, 15_000, { label: 'Android ended the background Tipami process with checkout still open' })
    appStoppedAt = Date.now()
  }
  chrome.stage = 'payment-document'
  const page = await attach(target.id)
  const confirmStatuses: number[] = []
  const stripeStatuses: number[] = []
  let trustedPayClicks = 0
  const checkoutInput: { type: string, onPayButton: boolean, onReturnLink: boolean, x: number, y: number }[] = []
  const returnLink = 'a[href="tipami://payment-return"], a[href^="tipami://payment-return?ref="]'
  const browserTransitions: { event: string, visibility: string, focused: boolean, sinceNavigationMs: number }[] = []
  let payBounds: string | undefined
  let stripeConfirmRequests = 0
  const isStripeConfirmation = (url: URL) => url.origin === 'https://api.stripe.com'
    && /^\/v1\/payment_intents\/[^/]+\/confirm$/.test(url.pathname)

  async function observePayments(target: Cdp) {
    target.on('Network.requestWillBeSent', ({ request, type, redirectResponse }) => {
      if (request.method === 'POST' && URL.canParse(request.url) && isStripeConfirmation(new URL(request.url)))
        stripeConfirmRequests++
      if (type === 'Document') {
        const destination = chromePageKind(request.url, origin)
        if (destination === 'stripe-payment-redirect' || destination === 'stripe-page')
          chrome.stripeNavigations.push({ at: Date.now(), destination, redirectStatus: redirectResponse?.status })
      }
    })
    target.on('Network.responseReceived', ({ response }) => {
      if (!URL.canParse(response.url))
        return
      const url = new URL(response.url)
      if (isStripeConfirmation(url))
        stripeStatuses.push(response.status)
      if (url.origin === origin && url.pathname === '/api/payment/native/confirm')
        confirmStatuses.push(response.status)
    })
    await target.send('Network.enable')
  }

  async function returnState() {
    const [browser, nodes] = await Promise.all([
      read(page, `(() => {
        const link = document.querySelector(${JSON.stringify(returnLink)})
        const rect = link?.getBoundingClientRect()
        const viewport = globalThis.visualViewport
        return {
          visibility: document.visibilityState,
          focused: document.hasFocus(),
          linkPresent: Boolean(link),
          linkInViewport: Boolean(rect && viewport && rect.bottom > viewport.offsetTop
            && rect.top < viewport.offsetTop + viewport.height),
        }
      })()`).catch(() => null),
      device.uiNodes(),
    ])
    const nativeIds = new Set(nodes.filter(node => node.package === packageName).map(node => node['resource-id']))
    return {
      browser,
      chromeOnScreen: nodes.some(node => node.package === 'com.android.chrome'),
      returnLinkExposed: nodes.some(node => node.package === 'com.android.chrome'
        && (node.text === returnLabel || node['content-desc'] === returnLabel)),
      placeOnScreen: nativeIds.has('native-place-scroll'),
      paidReceiptOnScreen: nativeIds.has(group ? 'native-place-scroll' : 'native-checkout-scroll') && nativeIds.has(receiptAction),
      homeOrderCardOnScreen: nativeIds.has('native-home-active-order'),
    }
  }

  try {
    await observePayments(page)
    let readsBeforeDocument = 0
    await waitFor(async () => {
      try {
        return await read(page, `document.body?.innerText.includes('Stripe test mode') || undefined`)
      }
      catch (error) {
        // Chrome can expose the tab before it creates the first document context.
        if (!(error instanceof Error) || error.message !== 'Cannot find default execution context')
          throw error
        readsBeforeDocument++
        return undefined
      }
    }, 35_000, { label: 'The browser payment form identifies Stripe test mode' })
    console.log('Android Chrome payment document is ready.', { readsBeforeDocument })
    assert(await read(page, `(() => {
      const url = new URL(location.href)
      const attempt = url.searchParams.get('attempt')
      if (url.hash || !/^[a-f0-9]{32}$/.test(attempt ?? '')) return false
      const stored = JSON.parse(sessionStorage.getItem('tipami.native-payment-attempts') ?? '{}')
      const encoded = stored[attempt]?.token?.split('.')[0]
      if (!encoded) return false
      const grant = JSON.parse(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')))
      return ${group
        ? `grant.code === ${JSON.stringify(group.code)} && grant.shareUuid === ${JSON.stringify(group.shareUuid)}`
        : `grant.orderId === ${orderId}`}
    })()`), 'The hosted form belongs to the native receipt')

    chrome.stage = method === 'card' ? 'stripe-card-frame' : 'stripe-bank-choice'
    const frame = method === 'card'
      ? await stripeFrame(page, cardField, 'The live Stripe card frame is ready on the Android device')
      : null

    const alert = 'section[data-payment-order] [role="alert"]'
    const visibleAlerts = `[...document.querySelectorAll(${JSON.stringify(alert)})]
      .filter(node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible')
      .map(node => node.textContent.trim()).filter(Boolean)`
    const heightBeforeEditing = await viewportHeight(page)
    page.on('Runtime.bindingCalled', ({ name, payload }) => {
      if (name === 'recordTipamiBrowserTransition') {
        browserTransitions.push(JSON.parse(payload) as (typeof browserTransitions)[number])
        return
      }
      if (name !== 'recordTipamiCheckoutInput')
        return
      const input = JSON.parse(payload) as (typeof checkoutInput)[number]
      checkoutInput.push(input)
      if (input.type === 'click' && input.onPayButton)
        trustedPayClicks++
    })

    async function tapPay() {
      // Scroll in the margin until Chrome can deliver a tap to the button's center.
      const button = await visiblePayButton(page)
      assert.equal(button.package, 'com.android.chrome', 'Pay is visible in the system browser')
      payBounds = button.bounds
      await device.tapNode(button)
    }

    async function submitCard(cardFrame: Cdp, number: string, label: string) {
      await fillCard(cardFrame, number)
      await device.dismissKeyboard()
      const before = trustedPayClicks
      await tapPay()
      await waitFor(() => trustedPayClicks > before || undefined, 8_000, {
        label: `Android Chrome delivered the Pay tap for ${label}`,
      })
      assert.equal(trustedPayClicks, before + 1)
    }

    async function submitBank(authorize: boolean) {
      chrome.stage = 'stripe-bank-choice'
      const option = await device.visible(/^iDEAL(?:\s*[|/]\s*Wero)?$/i, 'down', true)
      assert.equal(option.package, chromePackage, 'iDEAL is a selectable option in Android Chrome')
      await device.tapNode(option)
      chrome.stage = 'stripe-bank-billing'
      const bankFrame = await stripeFrame(page, `/iDEAL/i.test(document.body?.innerText || '')`, 'The Stripe Payment Element exposes its iDEAL fields')
      try {
        await observePayments(bankFrame)
        const filled = []
        for (const [field, selector, value] of [
          ['name', 'input[autocomplete="name"], input[name="name"]', 'Tipami Sandbox Buyer'],
          ['email', 'input[autocomplete="email"], input[name="email"]', 'buyer@example.com'],
        ] as const) {
          const ready = await read<boolean>(bankFrame, `(() => {
            const field = document.querySelector(${JSON.stringify(selector)})
            if (!field?.getClientRects().length || field.value.trim()) return false
            field.focus()
            return true
          })()`)
          if (ready) {
            await bankFrame.send('Input.insertText', { text: value })
            assert(await read(bankFrame, `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`),
              `Stripe accepted the sandbox billing ${field}`)
            filled.push(field)
          }
        }
        console.log('Stripe iDEAL billing fields filled', { filled })
      }
      finally {
        bankFrame.disconnect()
      }
      // Chrome may still have its visual viewport reduced by the keyboard
      // after Android reports the IME window hidden for the Stripe iframe.
      const keyboardDismissed = await device.dismissKeyboard(async () => await viewportHeight(page) < heightBeforeEditing * 0.8)
      console.log('Android keyboard after iDEAL billing entry', { keyboardDismissed })
      chrome.stage = 'stripe-bank-submission'
      const previousAlerts = await read<string[]>(page, visibleAlerts)
      await tapPay()
      chrome.stage = 'stripe-test-bank'
      // The click observer can lose its event when Stripe navigates. A real
      // test bank document proves that Pay secured a new authentication.
      const result = await waitFor(async () => {
        const state = await read<{ bank: boolean, alerts: string[] }>(page, `({
          bank: location.protocol === 'https:' && location.hostname.endsWith('.stripe.com')
            && /authorize test payment/i.test(document.body?.innerText || '')
            && /fail test payment/i.test(document.body?.innerText || ''),
          alerts: location.origin === ${JSON.stringify(origin)} ? ${visibleAlerts} : [],
        })`).catch(() => null)
        if (state?.bank)
          return { bank: true as const }
        const message = state?.alerts.find(alert => !previousAlerts.includes(alert))
        if (message)
          return { bank: false as const, alert: redactCheckoutAlert(message) }
      }, 35_000, { label: 'Stripe’s sandbox bank offers authorization and failure' })
      assert(result.bank, `Tipami displayed a sandbox payment alert after Pay: ${result.bank ? '' : result.alert}`)
      console.log(authorize ? 'Stripe reopened its test bank for the retry.' : 'Stripe opened its test bank from Tipami.')
      const action = await device.visible(authorize ? /^Authorize test payment$/i : /^Fail test payment$/i, 'down', true)
      assert.equal(action.package, chromePackage, 'Stripe’s test bank is open in Android Chrome')
      await device.tapNode(action)
      chrome.stage = 'stripe-bank-return'
    }

    try {
      if (frame)
        await observePayments(frame)
      await page.send('Runtime.addBinding', { name: 'recordTipamiCheckoutInput' })
      await page.send('Runtime.addBinding', { name: 'recordTipamiBrowserTransition' })
      const observeInput = `(() => {
        for (const type of ['pointerdown', 'pointerup', 'click']) {
          document.addEventListener(type, (event) => {
            if (event.isTrusted && event.target instanceof Element) {
              recordTipamiCheckoutInput(JSON.stringify({
                type, onPayButton: Boolean(event.target.closest(${JSON.stringify(pay)})),
                onReturnLink: Boolean(event.target.closest(${JSON.stringify(returnLink)})),
                x: event.clientX, y: event.clientY,
              }))
            }
          }, true)
        }
        const record = (event) => recordTipamiBrowserTransition(JSON.stringify({
          event: event.type, visibility: document.visibilityState, focused: document.hasFocus(),
          sinceNavigationMs: Math.round(performance.now()),
        }))
        document.addEventListener('visibilitychange', record)
        for (const event of ['focus', 'blur', 'pagehide']) globalThis.addEventListener(event, record)
      })()`
      await read(page, observeInput)

      if (frame) {
        chrome.stage = 'stripe-card-submission'
        await submitCard(frame, '4000000000000002', 'the declined card')
        await waitFor(async () => await read(page, `/declined/i.test(document.querySelector(${JSON.stringify(alert)})?.textContent || '') || undefined`),
          45_000, { label: 'The browser displays the Stripe card decline' })
      }
      else {
        await submitBank(false)
        await waitFor(() => read(page, `location.origin === ${JSON.stringify(origin)} && location.pathname === '/payment/native' && (() => {
          const message = document.querySelector(${JSON.stringify(alert)})
          const form = document.querySelector('[data-card-element]')
          return message?.textContent?.includes('Your bank did not approve the payment.')
            && message.getClientRects().length > 0 && form
            && Boolean(message.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING)
        })()`).catch(() => false), 35_000, { label: 'The verified bank refusal appears before the payment form' })
        await read(page, observeInput)
      }
      if (group) {
        await group.verify('verify-declined-share')
        assert.equal(await fixtureOrder(), undefined)
        console.log('Stripe declined the guest card. The same share remains payable and the kitchen has no order.')
      }
      else {
        const pending = await fixtureOrder()
        assert(pending?.id === orderId && pending.awaitingPayment, 'A failed payment keeps the original kitchen order unpaid')
        console.log(frame ? 'Stripe declined the first test card and kept the same order payable.'
          : 'The test bank refused payment and returned to the same payable order.')
      }

      if (frame)
        await submitCard(frame, group ? groupFundingCard : '4242424242424242', 'the replacement card')
      else
        await submitBank(true)
      await waitFor(async () => {
        const paid = await read<boolean>(page, paidInTestMode).catch(() => undefined)
        if (paid)
          return true
        // A bank redirect or a closed card tab can return to the app before
        // the debugger observes the confirmation page.
        if (!frame || paid === undefined)
          return verifyNativePaymentReturn(await returnState(), guestReceipt)
        return false
      }, 70_000, { label: 'The sandbox payment reaches the browser confirmation or the native receipt' })
      confirmedPayment = true
    }
    catch (error) {
      const paymentState = await read(page, `(() => {
        const section = document.querySelector('section[data-payment-order]')
        const message = section?.querySelector('[role="alert"]')?.textContent || ''
        const button = section?.querySelector('button.storefront-cta:not([disabled])')
        const viewport = globalThis.visualViewport
        return {
          formPresent: Boolean(section),
          cardFramePresent: Boolean(section?.querySelector('[data-card-element] iframe')),
          payEnabled: Boolean(button),
          payRect: button?.getBoundingClientRect().toJSON(),
          viewport: viewport && { width: viewport.width, height: viewport.height, offsetTop: viewport.offsetTop, scale: viewport.scale },
          pixelRatio: globalThis.devicePixelRatio,
          alertPresent: Boolean(message),
          declined: /declined/i.test(message),
          incomplete: /incomplete|invalid|enter your/i.test(message),
          missingBillingDetails: /name|email|billing|address|required/i.test(message),
        }
      })()`).catch(() => null)
      const alerts = (await read<string[]>(page, `location.origin === ${JSON.stringify(origin)} ? ${visibleAlerts} : []`)
        .catch(() => [])).map(redactCheckoutAlert)
      console.log('Browser payment state after failure', { paymentState, alerts, heightBeforeEditing, payBounds, checkoutInput })
      throw error
    }
    finally {
      frame?.disconnect()
    }

    chrome.stage = 'payment-return'
    const beforeReturn = await returnState()
    console.log('Paid checkout at the handoff to Tipami', beforeReturn)
    try {
      returnTappedAt = await returnFromPayment('receipt')
      if (returnTappedAt) {
        console.log('The system browser confirmed the charge and opened Return to Tipami.')
      }
      else {
        console.log('The system browser confirmed the charge and Tipami reopened to the paid receipt.')
      }
    }
    catch (error) {
      console.log('Android did not reach either payment return control', await returnState())
      throw error
    }
  }
  finally {
    // Keep browser evidence to status codes, UI state, and trusted input counts.
    console.log('Confirmation observations', {
      trustedPayClicks,
      trustedReturnClicks: checkoutInput.filter(input => input.type === 'click' && input.onReturnLink).length,
      stripeConfirmRequests,
      stripeStatuses,
      confirmStatuses,
      browserTransitions,
    })
    page.disconnect()
  }

  if (group) {
    assert(guestReceipt)
    await guestReceipt()
    await group.verify('verify-guest-receipt')
    assert.equal(await fixtureOrder(), undefined)
    await group.verify('pay-web-host')
    assert.equal(await fixtureOrder(), undefined)
    submitted = true
    await group.verify('place-group')
    const order = await waitFor(fixtureOrder, 30_000, { label: 'One split pickup reached the kitchen' })
    orderId = order.id
    assert.equal(order.orderType, 'PICKUP')
    assert.equal(order.totalCents, 2577)
    assert.equal(Date.parse(order.scheduledFor ?? ''), Date.parse(schedule.slot))
    assert.equal(order.items.reduce((n, line) => n + line.quantity, 0), 3)
    await waitForGroupSettlement(order.id, fixtureOrder)
    // Placement restores the restaurant controls above the bill. The receipt
    // can move below the viewport even while the same guest remains signed in.
    await device.visible('native-group-banner-text', 'up', false, undefined, undefined, 'native-place-scroll')
    await device.visible('This group order was placed.')
    await guestReceipt('down')
    await device.visible(group.guest + ' (You) · Paid', 'down', false, undefined, undefined, 'native-place-scroll')
    assert(!(await device.uiNodes()).some(node => node['resource-id'] === 'native-share-track'))
    await device.visible('native-group-banner-text', 'up', false, undefined, undefined, 'native-place-scroll')
    await guestReceipt('down')
    guestReceiptVerified = true
    console.log(`Android resumed the private guest receipt. The host placed split pickup ${orderId}.`)
  }
  else {
    await device.visible(receiptAction)
    await device.visible(amount)
    await device.press(receiptAction, 'down')
    await device.visible('native-track-scroll')
    await device.visible('Order received')
    await device.visible(restaurant)
    await device.visible(confirmation, 'down')
    await device.visible(`1 × ${dish}`, 'down')
    await device.visible(amount, 'down')

    await waitFor(async () => {
      const paid = await fixtureOrder()
      return paid && paid.id === orderId && !paid.awaitingPayment && paid.status === 'PENDING'
    }, 40_000, { label: 'The same paid order reached the kitchen after merchant settlement' })
    console.log(`The native app resumed the paid receipt and opened tracking for order ${orderId}.`)
  }
  chrome.stage = 'paid-receipt'

  if (!group && method === 'card') {
    chrome.stage = 'order-change-first-payment'
    const tipCents = 200
    const tipAmount = nativeMoney(tipCents, '€', 'en')
    await device.press('native-track-change-tip', 'down')
    await device.visible('native-track-change-tip-amount', 'down')
    await device.enterText('native-track-change-tip-amount', '2.00')
    await device.visible(`Add ${tipAmount}`, 'down')
    await device.press('native-track-change-confirm', 'down')
    const first = await changePayment()
    try {
      const unpaidCard = await stripeFrame(first.tab, cardField, 'Stripe is ready to take the original tip payment')
      unpaidCard.disconnect()
    }
    finally {
      first.tab.disconnect()
    }

    chrome.stage = 'order-change-browser-closed'
    await device.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    await device.visible('native-track-scroll')
    assert.equal((await fixtureOrder())?.totalCents, total, 'Closing the unpaid change leaves the order total intact')
    await device.visible(`Tip for your courier · ${tipAmount}`, 'down')
    const resumeId = `native-track-resume-change-${first.changeId}`
    await device.press(resumeId, 'down')
    chrome.stage = 'order-change-resumed-payment'
    const second = await changePayment(first.attempt)
    try {
      assert(second.changeId === first.changeId, 'The resumed checkout belongs to the original adjustment')
      const card = await stripeFrame(second.tab, cardField, 'Stripe is ready to take the resumed tip payment')
      try {
        await fillCard(card, '4242424242424242')
        await device.dismissKeyboard()
        const button = await visiblePayButton(second.tab)
        assert.equal(button.package, chromePackage)
        await device.tapNode(button)
        await waitFor(() => read<boolean>(second.tab, paidInTestMode), 70_000, { label: 'Stripe verified the resumed tip payment' })
      }
      finally {
        card.disconnect()
      }
      await returnFromPayment('tracking')
    }
    finally {
      second.tab.disconnect()
    }

    await device.visible(nativeMoney(total + tipCents, '€', 'en'), 'down')
    await waitFor(async () => {
      const updated = await fixtureOrder()
      return updated?.id === orderId && updated?.totalCents === total + tipCents
        && !(await device.uiNodes()).some(node => node['resource-id'] === resumeId)
    }, 40_000, { label: 'The original paid order includes exactly one tip and no longer offers its pending payment' })
    chrome.stage = 'order-change-paid'
    console.log('Android closed and resumed the same Stripe tip adjustment. The order total increased by exactly one tip.')
  }
}
catch (error) {
  await inspectChromeTargets?.().catch(() => {})
  await recordChromeTransport('failure')
  try {
    const nodes = await device.uiNodes()
    const chromeNodes = nodes.filter(node => node.package === chromePackage)
    chrome.failureScreen = {
      tipamiVisible: nodes.some(node => node.package === packageName),
      chromeVisible: chromeNodes.length > 0,
      androidErrorDialog: nodes.some(node => node['resource-id'] === 'android:id/aerr_close'),
      ...chromeCheckoutSurface(chromeNodes),
    }
    const snapshot = nodes
      .filter(node => node.package === packageName && node.class !== 'android.widget.EditText')
      .map(node => ({ id: node['resource-id'], text: group ? undefined : node.text, label: group ? undefined : node['content-desc'], bounds: node.bounds, enabled: node.enabled === 'true' }))
    await Bun.write(resolve(artifacts, 'native-screen.json'), JSON.stringify(snapshot, null, 2))
  }
  catch {
    console.warn('Could not capture the native screen after the acceptance failure.')
  }
  throw error
}
finally {
  try {
    await recordPaymentHandoff().catch(() => console.warn('Could not record the Android payment handoff activity.'))
    if (submitted) {
      let order = await fixtureOrder()
      if (!order && !orderId) {
        // The device might have sent the request before the receipt became visible.
        const deadline = Date.now() + 15_000
        while (!order && Date.now() < deadline) {
          await Bun.sleep(500)
          order = await fixtureOrder()
        }
      }
      assert(!orderId || order?.id === orderId, `The demo kitchen must still contain acceptance order ${orderId}`)
      if (order) {
        assert(order.canCancel || order.status === 'CANCELLED', `The demo kitchen cannot cancel acceptance order ${order.id}`)
        assert.equal(order.orderType, group ? 'PICKUP' : 'DELIVERY')
        if (order.canCancel) {
          console.log(`Cancelling sandbox fixture order ${order.id} through the demo kitchen.`)
          const cancelled = await merchant.send(`/api/merchant/orders/${order.id}/status`, 'POST', { status: 'CANCELLED' })
          assert.equal(cancelled.status, 200, `Sandbox fixture order ${order.id} must be cancelled`)
        }
        const settled = await waitFor(async () => {
          const current = await fixtureOrder()
          if (current?.id === order.id && current.status === 'CANCELLED'
            && (current.cancellationPayment === 'refunded' || (!confirmedPayment && current.cancellationPayment === 'none')))
            return current
        }, 35_000, { label: `sandbox fixture order ${order.id} to be cancelled and refunded if paid` })
        await group?.refunded()
        if (group && guestReceiptVerified) {
          const label = 'Refunded · ' + group.shareUuid.slice(0, 8)
          await waitFor(async () => (await device.uiNodes()).some(node =>
            node.package === packageName && node['resource-id'] === 'native-share-receipt'
            && (node.text === label || node['content-desc'] === label)),
          30_000, { label: 'The guest receipt shows the full refund for the same share' })
          console.log('Android updated the paid guest receipt to Refunded after cancellation.')
        }
        console.log(`Sandbox fixture order ${settled.id} is cancelled. Test payment outcome ${settled.cancellationPayment ?? 'none'}.`)
      }
    }
  }
  finally {
    await recordChromeDiagnostics().catch(() => console.warn('Could not record Android Chrome diagnostics.'))
    await device.dispose()
  }
}
