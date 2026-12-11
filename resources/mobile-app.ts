import type { NativeCraft } from '@stacksjs/stx/native'
import { createNativeApi } from './functions/native-api'
import { runNativeCourierLocation } from './functions/native-courier-location'
import { runNativeCourierOffers } from './functions/native-courier-offers'
import { bindMacosDesktopRouter, setupMacosDesktopChrome } from './functions/native-desktop'
import { restoreNativeBrowserCheckout } from './lib/native-payment-return'

/** Keep courier tracking, offer handling, and macOS desktop chrome active across all screens. */
export default function app(host: NativeCraft): () => void {
  bindMacosDesktopRouter(host)
  const stopDesktop = setupMacosDesktopChrome(host)
  const api = createNativeApi(host)
  const stopLocation = runNativeCourierLocation(host, api)
  const stopOffers = runNativeCourierOffers(host, api)
  const stopPayment = restoreNativeBrowserCheckout(host, api)
  return () => {
    stopDesktop()
    stopLocation()
    stopOffers()
    stopPayment()
  }
}
