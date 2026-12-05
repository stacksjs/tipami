import type { AcceptanceLocale } from './android-checkout'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { acceptanceCopy, acceptanceLocales } from './android-checkout'
import { packageName, startAndroidDevice } from './android-device'

const [apk, database, artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
const port = '47227'
assert(apk && database && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
assert(process.env.APP_ENV === 'development' && process.env.APP_URL === `http://localhost:${port}`
  && resolve(process.env.DB_DATABASE_PATH ?? '') === resolve(database), 'Use the isolated Android acceptance environment')

const tabs = [
  { path: '/', screen: 'home', label: 'nav.home' },
  { path: '/discover', screen: 'discover', label: 'nav.discover' },
  { path: '/saved', screen: 'saved', label: 'nav.favorites' },
  { path: '/orders', screen: 'orders', label: 'nav.orders' },
  { path: '/account', screen: 'account', label: 'nav.account' },
] as const
const device = await startAndroidDevice(sdk, artifacts)

async function selectLanguage(locale: AcceptanceLocale) {
  const language = nativeLanguageOptions.find(option => option.code === locale)!
  await device.open('account')
  await device.visible('native-account-scroll')
  await device.press(`native-language-${locale}`, 'down')
  await device.visible(acceptanceCopy(locale).t('native.account.language_selected', { language: language.label }))
}

async function verifyBuyerTabs(locale: AcceptanceLocale, selected: (typeof tabs)[number]) {
  const copy = acceptanceCopy(locale)
  await device.visible(`native-${selected.screen}-scroll`)
  return waitFor(async () => {
    const nodes = await device.uiNodes()
    const controls = tabs.map(tab => nodes.find(node => node['resource-id'] === `craft-tab-${tab.path}`
      && node['content-desc'] === copy.t(tab.label) && node.selected === String(tab === selected)))
    return controls.every(Boolean) ? controls.map(node => node!.bounds) : undefined
  }, 35_000, { label: `${locale} tab accessibility labels and selected state for ${selected.path}` })
}

try {
  await device.adb('reverse', `tcp:${port}`, `tcp:${port}`)
  await device.adb('install', apk)
  await device.adb('shell', 'wm', 'size', '360dpx800dp')
  assert.match(await device.adb('shell', 'am', 'get-config'), /\bw360dp\b/)
  for (const [appearance, nightMode] of [['light', 'no'], ['dark', 'yes']] as const) {
    await device.adb('shell', 'am', 'force-stop', packageName)
    await device.adb('shell', 'cmd', 'uimode', 'night', nightMode)
    assert.equal(await device.adb('shell', 'cmd', 'uimode', 'night'), `Night mode: ${nightMode}`)
    for (const locale of acceptanceLocales) {
      await selectLanguage(locale)
      const bounds = await verifyBuyerTabs(locale, tabs[4])
      for (const tab of tabs) {
        await device.press(`craft-tab-${tab.path}`)
        assert.deepEqual(await verifyBuyerTabs(locale, tab), bounds, 'The dock keeps all five touch targets in place')
        await device.screenshot(`tabs-360dp-${appearance}-${locale}-${tab.screen}`)
        if (tab.screen === 'home') {
          const cart = acceptanceCopy(locale).t('carts_screen.title')
          await device.visible('native-home-search')
          await device.visible(cart)
          if (locale === 'en') {
            await device.press(cart)
            await device.visible('native-carts-scroll')
            await device.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
            await verifyBuyerTabs(locale, tab)
          }
        }
      }
      console.log(`${locale} ${appearance} navigation passed at 360 dp.`)
    }
  }
}
catch (error) {
  await device.screenshot('navigation-failure').catch(() => {})
  throw error
}
finally {
  await device.dispose()
}
