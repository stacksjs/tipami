import { expect, test } from 'bun:test'
import { androidActivityFinishReason, androidChromeActivity, chromeCheckoutSurface, chromeExitReasons, chromePageKind, chromePackageSnapshot, chromeProcessKills, chromeProcessTimeline, redactCheckoutAlert } from '../acceptance/android-payment-diagnostics'

test('keeps the sandbox payment alert actionable and redacts fixture and provider values', () => {
  expect(redactCheckoutAlert('  Your bank did not approve the payment.\n Try again. ')).toBe('Your bank did not approve the payment. Try again.')
  expect(redactCheckoutAlert('Could not verify Tipami Sandbox Buyer, buyer@example.com, pi_Abc_secret_Def, https://example.com/private and 123456.'))
    .toBe('Could not verify [buyer], [email] [identifier], [url] and [value]')
})

test('classifies browser targets without exporting URLs, payment grants, or redirect data', () => {
  const origin = 'https://tipami.org'
  expect(chromePageKind(`${origin}/payment/native?attempt=private#grant`, origin)).toBe('hosted-payment')
  expect(chromePageKind(`${origin}/de/payment/native#private`, origin)).toBe('hosted-payment')
  expect(chromePageKind(`${origin}/api/payment/notice`, origin)).toBe('sandbox-preflight')
  expect(chromePageKind('chrome-error://chromewebdata/', origin)).toBe('browser-error-page')
  expect(chromePageKind('https://other.example/payment/native?attempt=private', origin)).toBe('other-page')
  expect(chromePageKind('https://pm-redirects.stripe.com/redirect/private', origin)).toBe('stripe-payment-redirect')
  expect(chromePageKind('https://hooks.stripe.com/redirect?client_secret=private', origin)).toBe('stripe-page')
  expect(chromePageKind('about:blank', origin)).toBe('browser-internal-page')
  expect(chromePageKind('', origin)).toBe('unaddressed')
})

test('reports visible Chrome checkout landmarks without retaining fields, hidden content, or arbitrary labels', () => {
  const node = { package: 'com.android.chrome', bounds: '[10,20][100,200]', class: 'android.widget.TextView' }

  expect(chromeCheckoutSurface([
    { ...node, text: 'Pay for your Tipami order' },
    { ...node, 'content-desc': '  Stripe  test mode  ' },
    { ...node, 'resource-id': 'com.android.chrome:id/custom_tabs_toolbar', text: 'https://tipami.org/payment/native#private' },
    { ...node, class: 'android.widget.EditText', text: 'Aw, Snap!' },
    { ...node, bounds: '[0,0][0,0]', text: 'net::ERR_CONNECTION_RESET' },
    { ...node, package: 'org.tipami.app', text: 'Return to Tipami' },
    { ...node, text: 'Page unavailable: net::ERR_ADDRESS_UNREACHABLE https://tipami.org/payment/native#private' },
  ])).toEqual({
    setupPrompt: false,
    progressBar: false,
    webView: false,
    checkoutHeading: true,
    stripeTestMode: true,
    returnAction: false,
    tabCrashed: false,
    customTabToolbar: true,
    browserNetworkError: 'net::ERR_ADDRESS_UNREACHABLE',
  })
})

test('distinguishes Chrome setup, loading and visible web content without exporting the browser tree', () => {
  const node = { package: 'com.android.chrome', bounds: '[10,20][100,200]', class: 'android.widget.Button' }
  const setup = chromeCheckoutSurface([{ ...node, text: 'Use without an account' }])
  expect(setup).toMatchObject({ setupPrompt: true, progressBar: false, webView: false })
  const loading = chromeCheckoutSurface([
    { ...node, class: 'android.widget.ProgressBar' },
    { ...node, class: 'android.webkit.WebView', text: 'private checkout' },
    { ...node, class: 'android.widget.EditText', text: 'No thanks' },
    { ...node, bounds: '[0,0][0,0]', text: 'Use without an account' },
  ])
  expect(loading).toMatchObject({ setupPrompt: false, progressBar: true, webView: true })
  expect(JSON.stringify(loading)).not.toContain('private')
})

test('extracts the Android activity finish reason without preserving unchecked details', () => {
  const activity = '[0,48264,19,com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity,'
  expect(androidActivityFinishReason(activity + 'app-request]')).toBe('app-request')
  expect(androidActivityFinishReason(activity + 'https://tipami.org/payment/native?attempt=private]')).toBeUndefined()
})

test('extracts only the Chrome activity class from Android events', () => {
  expect(androidChromeActivity('[0,42,19,com.android.chrome/org.chromium.chrome.browser.customtabs.CustomTabActivity,android.intent.action.VIEW,NULL,https://tipami.org/payment/native#private,0]'))
    .toBe('org.chromium.chrome.browser.customtabs.CustomTabActivity')
  expect(androidChromeActivity('[0,42,com.android.chrome/.Main,performResume,10]')).toBe('.Main')
  expect(androidChromeActivity('[0,42,19,org.tipami.app/.MainActivity,https://tipami.org/payment/native#private]')).toBeUndefined()
  expect(androidChromeActivity('[0,42,19,com.android.chrome/https://tipami.org/payment/native#private]')).toBeUndefined()
})

test('keeps only Chrome process IDs and Android exit codes from the device report', () => {
  const result = chromeExitReasons(`
  ApplicationExitInfo #0:
    timestamp=2026-12-03 20:37:28.743 pid=4812 realUid=10154 packageUid=10154 definingUid=10154 user=0
    process=com.android.chrome reason=5 (CRASH_NATIVE) subreason=0 (UNKNOWN) status=0
    importance=100 pss=0 rss=0 description=intent=https://tipami.org/payment/native#secret state=empty trace=null
  ApplicationExitInfo #1:
    pid=4813
    process=com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0
    reason=2 (SIGNALED) status=9
    subreason=0 (UNKNOWN)
  ApplicationExitInfo #2:
    pid=4814
    process=org.tipami.app
    reason=1 (EXIT SELF)
`)
  expect(result).toEqual([
    { pid: 4812, process: 'com.android.chrome', reason: '5 (CRASH_NATIVE)', subreason: '0 (UNKNOWN)', status: 0 },
    { pid: 4813, process: 'com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0',
      reason: '2 (SIGNALED)', subreason: '0 (UNKNOWN)', status: 9 },
  ])
})

test('correlates Android process-kill records without exposing their raw descriptions', () => {
  const log = `
1770000001.240  443  443 I lowmemorykiller: Kill 'com.android.chrome' (4812), uid 10112, oom_score_adj 0 to free 1000kB rss; reason: device detail
1770000001.320  785  920 I am_kill : [0,4813,com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0,950, private detail,300]
1770000001.331  785  920 I am_kill : [0,4814,org.tipami.app,900,cached,250]
1770000001.350  785  920 I am_kill : [0,4815,unrelated.com.android.chrome,900,cached,250]
1769999999.900  443  443 I lowmemorykiller: Kill 'com.android.chrome' (4800), uid 10112, oom_score_adj 0 to free 1000kB rss
`
  expect(chromeProcessKills(log, 1770000000000)).toEqual([
    { at: 1770000001240, pid: 4812, process: 'com.android.chrome', source: 'low-memory-killer', oomScoreAdj: 0 },
    { at: 1770000001320, pid: 4813, process: 'com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0', source: 'activity-manager', oomScoreAdj: 950 },
  ])
})

test('identifies browser updates without retaining paths, intent details or install identifiers', () => {
  const snapshot = chromePackageSnapshot(`
    versionCode=636721933 minSdk=29 targetSdk=34
    versionName=124.0.6367.219
    codePath=/private/installation
    lastUpdateTime=2026-12-15 23:23:05
    installerPackageName=com.android.vending
    versionName=older
  `)
  expect(snapshot).toEqual({ version: '124.0.6367.219', versionCode: 636721933, updatedAt: '2026-12-15 23:23:05' })
  expect(chromePackageSnapshot('versionName=123.4#private\nlastUpdateTime=invalid')).toEqual({})
})

test('returning to the restaurant requires the paid share receipt before continuing', async () => {
  const { verifyNativePaymentReturn } = await import('../acceptance/android-payment-diagnostics')
  const restaurant = { chromeOnScreen: false, placeOnScreen: true, paidReceiptOnScreen: false }
  let reads = 0
  const receipt = async () => { reads++ }
  expect(await verifyNativePaymentReturn(restaurant)).toBe(false)
  expect(await verifyNativePaymentReturn({ ...restaurant, chromeOnScreen: true }, receipt)).toBe(false)
  expect(await verifyNativePaymentReturn({ ...restaurant, placeOnScreen: false }, receipt)).toBe(false)
  expect(reads).toBe(0)
  await expect(verifyNativePaymentReturn(restaurant, async () => { throw new Error('Wrong share') })).rejects.toThrow('Wrong share')
  expect(await verifyNativePaymentReturn(restaurant, receipt)).toBe(true)
  expect(reads).toBe(1)
  expect(await verifyNativePaymentReturn({ ...restaurant, placeOnScreen: false, paidReceiptOnScreen: true })).toBe(true)
})

test('traces the main Chrome process before payment without retaining intents or other applications', () => {
  const log = `
1769999999.999  785  920 I am_proc_died : [0,101,com.android.chrome,0,0]
1770000000.001  785  920 I am_proc_start: [0,2274,10112,com.android.chrome,activity,https://tipami.org/payment/native#secret]
1770000000.002  785  920 I am_proc_start: [0,1234,10112,com.android.chrome:renderer,service,private]
1770000000.003  785  920 I am_proc_died : [0,2274,com.android.chrome,900,19]
1770000000.004  785  920 I am_proc_died : [0,1111,org.tipami.app,900,19]
1770000000.005  785  920 I am_proc_start: [0,8032,10112,com.android.chrome,service,private]
1770000000.007  785  920 I am_proc_start: [0,8033,10112,com.android.chrome,private,secret]
1770000000.006  785  920 I am_proc_died : [0,1112,com.android.chrome.other,900,19]
`
  expect(chromeProcessTimeline(log, 1770000000000)).toEqual([
    { at: 1770000000001, pid: 2274, event: 'am_proc_start', startedBy: 'activity' },
    { at: 1770000000003, pid: 2274, event: 'am_proc_died' },
    { at: 1770000000005, pid: 8032, event: 'am_proc_start', startedBy: 'service' },
    { at: 1770000000007, pid: 8033, event: 'am_proc_start', startedBy: 'unknown' },
  ])
})
