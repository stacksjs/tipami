import { readFileSync } from 'node:fs'
import process from 'node:process'
import type { MobileConfig } from '@stacksjs/types'
import { androidNativeIcons } from '../resources/lib/native-android-icons'
import site from './site'

const build = 1
const applicationId = 'org.tipami.app'
const androidVersionCode = process.env.ANDROID_VERSION_CODE
if (androidVersionCode !== undefined && (!/^[1-9][0-9]{0,9}$/.test(androidVersionCode) || Number(androidVersionCode) > 2_100_000_000))
  throw new Error('ANDROID_VERSION_CODE must be a positive integer no greater than 2100000000.')
const androidGoogleServices = process.env.ANDROID_GOOGLE_SERVICES_FILE || undefined
const appUrl = process.env.APP_URL || 'https://tipami.org/'
const mobileUrl = new URL(appUrl.includes('://') ? appUrl : `https://${appUrl}`).href
// Universal links (iOS) and app links (Android) open the app for the site it
// was built for, the same one it talks to: nothing names a host but APP_URL.
const appHost = new URL(mobileUrl).hostname

/*
 * TestFlight testers, read when `buddy release:ios` or `release:testers` runs:
 * TESTFLIGHT_TESTERS, comma-separated email addresses, from the shell or the
 * gitignored .env. The addresses are people's own, so they are not in the repo.
 */
const testFlightTesters = (process.env.TESTFLIGHT_TESTERS ?? '')
  .split(',')
  .map(address => address.trim())
  .filter(Boolean)

type PermissionCopy = Record<'location_when_in_use' | 'location_always' | 'camera' | 'photo_library', string>

/** What iOS shows when it asks for a permission, in one language, from `locales/<language>.yml`. */
function permissionCopy(language: string): PermissionCopy {
  const file = new URL(`../locales/${language}.yml`, import.meta.url)
  const copy = (Bun.YAML.parse(readFileSync(file, 'utf8')) as { permissions?: Partial<PermissionCopy> }).permissions ?? {}
  for (const key of ['location_when_in_use', 'location_always', 'camera', 'photo_library'] as const) {
    if (!copy[key]?.trim())
      throw new Error(`locales/${language}.yml has no permissions.${key}`)
  }
  return copy as PermissionCopy
}

function usageDescriptions(language: string): Record<string, string> {
  const copy = permissionCopy(language)
  return {
    NSLocationWhenInUseUsageDescription: copy.location_when_in_use,
    NSLocationAlwaysAndWhenInUseUsageDescription: copy.location_always,
    NSCameraUsageDescription: copy.camera,
    NSPhotoLibraryUsageDescription: copy.photo_library,
  }
}

// Native STX screens rendered by Craft on iOS (UIKit/SwiftUI), Android Views,
// and macOS AppKit (`config/desktop.ts`). One shared native UI everywhere.
const nativeScreens = {
  '/': 'Home',
  '/discover': 'Discover',
  '/search': 'Search',
  '/carts': 'Carts',
  '/community': 'Community',
  '/places/:slug': 'Place',
  '/people/:handle': 'Person',
  '/lists/:slug': 'List',
  '/checkout/:slug': 'Checkout',
  '/payment-return': 'PaymentReturn',
  '/t/:token': 'Table',
  '/saved': 'Saved',
  '/orders': 'Orders',
  '/shares': 'Shares',
  '/home-kitchens': 'HomeKitchens',
  '/track': 'Track',
  '/rate': 'Rate',
  '/account': 'Account',
  '/courier': 'Courier',
  '/operator/:slug': 'Operator',
  '/admin': 'Admin',
}

/*
 * The paths a link to the site opens in the app, in every language: a German
 * reader shares `/de/places/...`. `public/.well-known/apple-app-site-association`
 * lists the same ones for iOS (tests/unit/app-links.test.ts holds them together).
 */
const linkedPaths = ['/places/:slug', '/track', '/t/:token', '/rate', '/lists/:slug', '/discover'] as const
const linkPrefixes = ['', ...site.i18n.locales.filter(locale => locale !== site.i18n.defaultLocale).map(locale => `/${locale}`)]
const localizedScreens = Object.fromEntries(linkPrefixes.filter(Boolean).flatMap(prefix =>
  linkedPaths.map(path => [`${prefix}${path}`, nativeScreens[path]])))

const nativeTabs = [
  { id: '/', title: 'Home', symbol: 'house.fill' },
  { id: '/discover', title: 'Discover', symbol: 'magnifyingglass' },
  { id: '/saved', title: 'Saved', symbol: 'heart.fill' },
  { id: '/orders', title: 'Orders', symbol: 'bag.fill' },
  { id: '/account', title: 'Account', symbol: 'person.crop.circle.fill' },
]

const tipamiShell = {
  nativeApp: 'resources/mobile-app.ts',
  nativeScreens: { ...nativeScreens, ...localizedScreens },
  tabs: nativeTabs,
  appIcon: 'public/images/logos/tipami-app.png',
  splash: {
    logo: 'public/images/logos/tipami.svg',
    text: site.name,
    font: 'node_modules/@expo-google-fonts/geist/700Bold/Geist_700Bold.ttf',
    accent: '#fa5f2c',
    size: 96,
  },
  url: mobileUrl,
  // Tangerine for the tab bar and navigation, a step deeper than the tile's so
  // a text button in it stays readable. The page colours are config/css.ts's `page`.
  tintColor: '#f4511e',
  backgroundColor: '#f5f5f7',
  backgroundColorDark: '#161617',
  capabilities: {
    geolocation: true,
    backgroundLocation: true,
    keepAwake: true,
    pushNotifications: true,
    secureStorage: true,
    haptics: true,
    share: true,
    // A buyer shows the courier their door: a photo taken or chosen on the
    // device, sent from tracking (resources/native/Track.stx).
    camera: true,
    // On-device camera card entry (#227), shipped in craft-native >= 0.0.617
    // with the Xcode 16.4 compiler guard fix (craft-native/craft#690).
    cardScanner: true,
    filePicker: true,
    // An order on its way is a Live Activity, and a tap on it comes back in
    // as a `tipami://` link (resources/lib/order-activity.ts).
    liveActivities: true,
    deepLinks: true,
  },
}

const shells = {
  ios: {
    ...tipamiShell,
    /*
     * The app's version, written here and nowhere else: `buddy release:ios`
     * reads it from this block and `--bump` rewrites it in place. Android
     * takes it from here below, so the two stores never disagree.
     */
    version: '1.0.0',
    bundleId: applicationId,
    buildNumber: String(build),
    output: process.env.IOS_OUTPUT,
    nativeScriptThread: 'background' as const,
    // English in the Info.plist, German and Dutch as `<language>.lproj/
    // InfoPlist.strings`, so iOS asks in the language the phone is set to.
    usageDescriptions: usageDescriptions('en'),
    localizedUsageDescriptions: {
      de: usageDescriptions('de'),
      nl: usageDescriptions('nl'),
    },
    associatedDomains: [`applinks:${appHost}`],
    deviceFamilies: ['iphone'],
    orientations: ['portrait'],
    // Tipami's Apple developer team. Not a secret: it is in every signed build.
    teamId: process.env.APPLE_TEAM_ID || '3JJRNQW6B7',
    /*
     * `buddy release:ios` archives, signs and uploads the build from the
     * machine that runs it, then hands it to the testers below. There is no
     * Xcode Cloud product behind this app, and the release needs none.
     */
    testFlightDelivery: 'upload',
    testFlightGroups: ['Internal Testing'],
    testFlightTesters,
  },

  android: {
    ...tipamiShell,
    mapProvider: 'maplibre',
    nativeIcons: androidNativeIcons,
    appLinks: [
      {
        host: appHost,
        paths: linkPrefixes.flatMap(prefix => linkedPaths.map(path => ({
          pattern: `${prefix}${path.replace(/\/:\w+$/, '/')}.*`,
        }))),
      },
    ],
    packageName: applicationId,
    versionCode: androidVersionCode === undefined ? build : Number(androidVersionCode),
    targetSdk: 36,
    output: process.env.ANDROID_OUTPUT,
    googleServicesFile: androidGoogleServices,
    capabilities: {
      ...tipamiShell.capabilities,
      pushNotifications: Boolean(androidGoogleServices),
    },
  },
} satisfies MobileConfig

export default {
  ...shells,
  android: { ...shells.android, version: shells.ios.version },
} satisfies MobileConfig
