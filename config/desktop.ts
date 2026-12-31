import type { DesktopConfig } from '@stacksjs/types'
import mobile from './mobile'

/**
 * Tipami Desktop (Craft native AppKit host on macOS).
 *
 * `appName`, `urlSchemes`, `nativeScreensDir`, `nativeScreens`, and
 * `minimumSystemVersion` are inferred by `@stacksjs/desktop-build` from
 * `package.json` and `resources/native/*.stx`.
 */
export default {
  macos: {
    bundleId: `${mobile.ios.bundleId}.desktop`,
    teamId: mobile.ios.teamId,
    version: mobile.ios.version,
    buildNumber: mobile.ios.buildNumber,
    category: 'public.app-category.food-and-drink',
    url: mobile.ios.url,
    initialScreen: 'Home',
    nativeApp: mobile.ios.nativeApp,
    shareStorage: { auth_token: `tipami.session:${String(mobile.ios.url || 'https://tipami.org').replace(/\/$/, '')}` },
    icon: mobile.ios.appIcon,
    maps: true,
    window: {
      width: 1280,
      height: 840,
      minWidth: 920,
      minHeight: 600,
      titlebarStyle: 'transparent',
      trafficLights: [18, 18],
    },
    dockMenu: [
      { title: 'Home', action: 'nav:/' },
      { title: 'Discover Nearby', action: 'nav:/discover' },
      { title: 'Search Hub', action: 'nav:/search' },
      { title: 'Active Carts', action: 'nav:/carts' },
      { title: 'Rescue Bags', action: 'nav:/discover?rescue=1' },
      { title: 'Community', action: 'nav:/community' },
      { title: 'Saved Places', action: 'nav:/saved' },
      { title: 'Your Orders', action: 'nav:/orders' },
      { title: 'Farms & Shares', action: 'nav:/shares' },
      { title: 'Home Kitchens', action: 'nav:/home-kitchens' },
      { title: 'Account & Dietary Profile', action: 'nav:/account' },
      { title: 'Settings...', action: 'settings' },
    ],
    permissions: {
      network: true,
      location: 'Find nearby kitchens, restaurants, farms, and live courier progress.',
      camera: 'Take a photo of your door, gate, or delivery entrance for the courier.',
    },
    privacy: {
      tracking: false,
      collectedDataTypes: [
        { type: 'NSPrivacyCollectedDataTypeEmailAddress', linked: true, tracking: false, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] },
        { type: 'NSPrivacyCollectedDataTypeName', linked: true, tracking: false, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] },
        { type: 'NSPrivacyCollectedDataTypeCoarseLocation', linked: false, tracking: false, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] },
      ],
      accessedApiTypes: [
        { type: 'NSPrivacyAccessedAPICategoryUserDefaults', reasons: ['CA92.1'] },
      ],
    },
  },
} satisfies DesktopConfig
