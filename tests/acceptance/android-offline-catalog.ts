import type { AcceptanceLocale } from './android-checkout'
import type { CatalogScreen } from './offline-catalog'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { collectAndroidAnr } from './android-anr'
import { acceptanceCopy, acceptanceLocales } from './android-checkout'
import { packageName, startAndroidDevice } from './android-device'
import { visibleHeight } from './android-horizontal-scroll'
import { createOfflineCatalogProbe } from './offline-catalog'

const [apk, database, artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
const origin = 'http://localhost:47227'
assert(apk && database && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
assert(process.env.APP_ENV === 'development' && process.env.APP_URL === origin
  && resolve(process.env.DB_DATABASE_PATH ?? '') === resolve(database), 'Use the isolated catalog acceptance environment')

const device = await startAndroidDevice(sdk, artifacts)
const probe = createOfflineCatalogProbe()
const photoPlace = 'Die Zwei'
const discoverViewport = 'native-discover-scroll'
const discoverSearch = 'native-discover-search'
const wuppertalRegion = 'native-discover-region-wuppertal'
const noPhotoPlace = { name: 'Cafe Podzelny', slug: 'wuppertal-cafe-podzelny' }
let checkingCardPhotos = false
let noPhotoResponses = 0

const narrowTrace: (Record<string, string | number>)[] = []
const retryTrace: { at: number, locale: AcceptanceLocale, screen: CatalogScreen, phase: string, bounds?: string, tap?: { x: number, y: number }, reportedScreens?: string[] }[] = []
let narrowCase = ''

function traceNarrowStep(step: string) {
  narrowTrace.push({ at: Date.now(), case: narrowCase, step })
}
const transport = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const attempt = probe.matchingRequest(url, request)
    if (attempt?.unavailable) {
      attempt.record(503)
      return new Response(null, { status: 503 })
    }
    const target = new URL(origin)
    target.pathname = url.pathname
    target.search = url.search
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    const response = await fetch(target, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    attempt?.record(response.status)
    if (narrowCase && request.method === 'GET' && url.pathname === '/api/businesses') {
      const query = url.searchParams.get('q')
      const fixture = query === photoPlace ? 'photo' : query === noPhotoPlace.name ? 'no-photo' : query ? 'partial' : 'empty'
      narrowTrace.push({
        at: Date.now(),
        case: narrowCase,
        fixture,
        category: url.searchParams.get('type') ?? '',
        status: response.status,
      })
    }
    if (checkingCardPhotos && request.method === 'GET' && url.pathname === '/api/businesses'
      && url.searchParams.get('q') === noPhotoPlace.name && response.ok) {
      // The seed catalog normally assigns every listing a fallback photo.
      const page = await response.clone().json() as { data: { slug: string, photo: string, photoSrcset: string }[] }
      const place = page.data.find(place => place.slug === noPhotoPlace.slug)
      if (!place)
        return response
      place.photo = ''
      place.photoSrcset = ''
      noPhotoResponses++
      return Response.json(page)
    }
    return response
  },
})

async function recover(screen: CatalogScreen, locale: AcceptanceLocale) {
  const retryId = `native-${screen}-retry`
  const viewport = screen === 'home' ? 'native-home-scroll' : discoverViewport
  const retryLabel = acceptanceCopy(locale).t('common.retry')
  // Home exposes Retry outside its scrolling list. Discover still recovers in its results area.
  if (screen === 'discover')
    await device.visible(discoverSearch, 'up', false, undefined, undefined, viewport)
  const scrollToRetry = screen === 'discover' ? 'down' : undefined
  for (const status of [503, 200] as const) {
    await device.visible(retryId, scrollToRetry, true, undefined, undefined, viewport)
    await device.visible(retryLabel)
    probe.next(status)
    const target = await device.visible(retryId, undefined, true)
    const at = Date.now()
    const tap = await device.tapNode(target)
    retryTrace.push({ at, locale, screen, phase: `Retry before HTTP ${status}`, bounds: target.bounds, tap })
  }
  const screenIds = ['native-home-scroll', discoverViewport, 'native-place-scroll']
  async function traceScreen(phase: string) {
    const nodes = await device.uiNodes()
    const reportedScreens = screenIds.filter(id => nodes.some(node => node['resource-id'] === id))
    retryTrace.push({ at: Date.now(), locale, screen, phase, reportedScreens })
  }
  try {
    await probe.finish()
  }
  catch (error) {
    await traceScreen('catalog response missing')
    throw error
  }
  await traceScreen('catalog response received')
  try {
    await device.visible(screen === 'home' ? 'native-home-partner-card' : 'native-discover-card', 'down', false, undefined, undefined, viewport)
  }
  catch (error) {
    await traceScreen('listing assertion failed')
    throw error
  }
  const nodes = await device.uiNodes()
  assert(!nodes.some(node => node['resource-id'] === retryId), 'Retry disappears after the catalog recovers')
  console.log(`${locale} ${screen} recovered the same catalog query after two failures.`)
}

async function selectLanguage(locale: AcceptanceLocale) {
  const language = nativeLanguageOptions.find(option => option.code === locale)!
  await device.open('account')
  await device.visible('native-account-scroll')
  await device.press(`native-language-${locale}`, 'down')
  await device.visible(acceptanceCopy(locale).t('native.account.language_selected', { language: language.label }))
}

async function showHome(label: string) {
  await device.press(label)
  const screen = await waitFor(async () => {
    const ids = (await device.uiNodes()).map(node => node['resource-id'])
    if (ids.includes('native-home-scroll'))
      return 'home'
    if (ids.includes('native-place-scroll'))
      return 'place'
  }, 35_000, { label: 'The selected Home tab or its retained place' })
  if (screen === 'place') {
    await device.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    await device.visible('native-home-scroll')
  }
}

async function verifyNarrowCards() {
  checkingCardPhotos = true
  const english = acceptanceCopy('en')
  await selectLanguage('en')
  await device.visible(english.t('native.account.sign_in_title'), 'up')
  await device.visible('native-account-email', 'down', true)
  await device.enterText('native-account-email', 'customer@tipami.test')
  await device.visible('native-account-password', 'down', true)
  await device.enterText('native-account-password', DEMO_PASSWORD, false)
  await device.press(english.t('account.sign_in'), 'down')
  await device.visible(english.t('nav.sign_out'))
  await device.adb('shell', 'wm', 'size', '360dpx800dp')
  assert.match(await device.adb('shell', 'am', 'get-config'), /\bw360dp\b/)

  const reset = 'native-discover-reset-filters'
  const all = 'native-discover-category-all'
  const selected = (node: Record<string, string>) => node.selected === 'true'
  for (const appearance of ['light', 'dark'] as const) {
    const nightMode = appearance === 'dark' ? 'yes' : 'no'
    await device.adb('shell', 'am', 'force-stop', packageName)
    await device.adb('shell', 'cmd', 'uimode', 'night', nightMode)
    assert.equal(await device.adb('shell', 'cmd', 'uimode', 'night'), `Night mode: ${nightMode}`)
    for (const locale of acceptanceLocales) {
      const copy = acceptanceCopy(locale)
      const save = copy.t('business.save')
      narrowCase = `${appearance}-${locale}`
      traceNarrowStep('open')
      await selectLanguage(locale)
      const accountTab = 'craft-tab-/account'
      const accountBounds = (await device.visible(accountTab)).bounds
      await device.open('discover')
      await device.visible(copy.t('carts_screen.title'))
      assert.equal((await device.visible(accountTab)).bounds, accountBounds, 'The Cart accessory keeps the Account tab in place')
      await device.visible(discoverSearch, 'up', false, undefined, undefined, discoverViewport)
      await device.press(wuppertalRegion, 'up', discoverViewport)
      await device.visible(wuppertalRegion, 'up', true, undefined, selected, discoverViewport)
      await device.press(all, 'up', discoverViewport)
      await device.visible(all, 'up', true, undefined, selected, discoverViewport)

      // The selected region is above Search and All is below it, so this
      // measures the full field at the current device density and font scale.
      const searchHeight = visibleHeight(await device.visible(discoverSearch, 'up', true, undefined, undefined, discoverViewport))
      traceNarrowStep('photo search')
      await device.enterText(discoverSearch, photoPlace)
      await device.visible(photoPlace, 'down', false, 0.5, node => node.class !== 'android.widget.EditText', discoverViewport)
      await device.visible(save, 'down', true, undefined, undefined, discoverViewport)
      await device.screenshot(`discover-360dp-${appearance}-${locale}-photo`)
      if (locale === 'en') {
        const title = await device.visible(photoPlace, 'up', true, 0.5, node => node.class !== 'android.widget.EditText', discoverViewport)
        await device.tapNode(title)
        await device.visible('native-place-scroll')
        await device.visible(photoPlace, 'down')
        await device.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
        await device.visible('native-discover-scroll')
      }
      traceNarrowStep('reset after photo')
      await device.press(reset, 'up', discoverViewport)
      await device.visible(all, 'up', true, undefined, selected, discoverViewport)
      // Reset can leave only a single pixel of the field in the scroll viewport.
      await device.visible(discoverSearch, 'up', true, undefined,
        node => node.text !== photoPlace && visibleHeight(node) >= searchHeight, discoverViewport)
      const previousNoPhotoResponses = noPhotoResponses
      traceNarrowStep('no-photo search')
      await device.enterText(discoverSearch, noPhotoPlace.name)
      traceNarrowStep('no-photo input accepted')
      await device.visible(noPhotoPlace.name, 'down', false, 0.5, node => node.class !== 'android.widget.EditText' && noPhotoResponses > previousNoPhotoResponses, discoverViewport)
      traceNarrowStep('no-photo result visible')
      await device.visible(save, 'down', true, undefined, undefined, discoverViewport)
      traceNarrowStep('no-photo save visible')
      await device.screenshot(`discover-360dp-${appearance}-${locale}-no-photo`)
      if (locale === 'de') {
        await device.press(save)
        await device.press(reset, 'up', discoverViewport)
        await device.press('craft-tab-/saved')
        await device.visible('native-saved-scroll')
        await device.visible(noPhotoPlace.name, 'down')
        await device.press(copy.t('saved.remove'), 'down')
        await device.visible(copy.t('saved.empty'), 'up')
      }
      else {
        await device.press(reset, 'up', discoverViewport)
      }
      console.log(`${locale} Discover captured both listing cards at 360 dp in ${appearance} mode.`)
    }
  }
}

try {
  await device.adb('install', apk)
  // No host listener is forwarded to the emulator on the initial launch.
  assert.doesNotMatch(await device.adb('reverse', '--list'), /\btcp:47227\b/)
  await device.adb('shell', 'am', 'start', '-W', '-n', `${packageName}/.MainActivity`)
  const initial = acceptanceCopy('en')
  await device.visible(initial.t('native.browse.load_failed'))
  await device.visible(initial.t('common.retry'))
  await device.screenshot('disconnected-launch')
  probe.beginColdRecovery()
  await device.adb('reverse', 'tcp:47227', `tcp:${transport.port}`)
  await device.press('native-home-retry')
  await probe.finish()
  await device.visible('native-home-partner-card', 'down', false, undefined, undefined, 'native-home-scroll')
  assert(!(await device.uiNodes()).some(node => node['resource-id'] === 'native-home-retry'))

  for (const locale of acceptanceLocales) {
    const copy = acceptanceCopy(locale)
    await selectLanguage(locale)

    probe.begin(locale, 'home')
    await showHome(copy.t('nav.home'))
    await recover('home', locale)

    await device.open('discover')
    await device.visible(discoverViewport)
    // Discover keeps its scroll position when the buyer changes language.
    await device.press(wuppertalRegion, 'up', discoverViewport)
    const filters = 'native-discover-fulfilment-filters'
    await device.pressInHorizontalRow(copy.t('home.demo_kitchens'), filters, 'start')
    probe.begin(locale, 'discover')
    await device.pressInHorizontalRow(copy.t('order.pickup'), filters, 'end')
    await recover('discover', locale)
    if (locale === 'de') {
      // The recovered catalog can leave the pickup carousel above the directory viewport.
      await device.visible(copy.t('pickup_map.spots_near_you'), 'up', false, undefined, undefined, discoverViewport)
      await device.visibleInHorizontalRow('Ayşes Küche', 'native-discover-pickup-row', 'end')
      await device.screenshot('discover-german-pickup-card')
    }
    await device.press('native-discover-reset-filters', 'up', discoverViewport)
    if (locale === 'de') {
      await device.visible(discoverSearch, 'up', false, undefined, undefined, discoverViewport)
      await device.visible(photoPlace, 'down', false, undefined, undefined, discoverViewport)
      await device.screenshot('discover-german-directory-card')
    }
  }
  probe.verify(acceptanceLocales)
  await verifyNarrowCards()
}
catch (error) {
  await device.screenshot('offline-catalog-failure').catch(() => {})
  const evidence = await collectAndroidAnr(device.adb, await device.uiNodes())
  if (evidence) {
    await Bun.write(resolve(artifacts, 'android-anr.json'), JSON.stringify(evidence, null, 2))
      .catch(() => console.warn('Could not save Android ANR evidence.'))
  }
  throw error
}
finally {
  try {
    await Promise.all([
      Bun.write(resolve(artifacts, 'offline-catalog.json'), JSON.stringify(probe.evidence, null, 2)),
      Bun.write(resolve(artifacts, 'offline-catalog-retry-trace.json'), JSON.stringify(retryTrace, null, 2)),
      Bun.write(resolve(artifacts, 'offline-catalog-scroll-gestures.json'), JSON.stringify(device.scrollGestures, null, 2)),
      Bun.write(resolve(artifacts, 'offline-catalog-horizontal-scroll.json'), JSON.stringify(device.horizontalScrollAttempts, null, 2)),
      Bun.write(resolve(artifacts, 'narrow-card-trace.json'), JSON.stringify(narrowTrace, null, 2)),
      Bun.write(resolve(artifacts, 'offline-catalog-adb-commands.json'), JSON.stringify(device.recentAdbCommands, null, 2)),
    ])
  }
  finally {
    transport.stop(true)
    await device.dispose()
  }
}
