import type { NativeCraft } from '@stacksjs/stx/native'
import { createNativeApi, SESSION_SNAPSHOT } from './functions/native-api'
import { runNativeCourierLocation } from './functions/native-courier-location'
import { runNativeCourierOffers } from './functions/native-courier-offers'
import { bindMacosDesktopRouter, setupMacosDesktopChrome } from './functions/native-desktop'
import { runNativeOrderAlerts } from './functions/native-order-alerts'
import { refreshNativeRegions } from './functions/native-regions'
import { sweepSecureStorage, wipeSecureStorageAfterReinstall } from './functions/native-secure-keys'
import { restoreNativeBrowserCheckout } from './lib/native-payment-return'

/** Keep courier tracking, offer and order alerts, and macOS desktop chrome active across all screens. */
export default function app(host: NativeCraft): () => void {
  bindMacosDesktopRouter(host)
  const stopDesktop = setupMacosDesktopChrome(host)
  const api = createNativeApi(host)
  // Which regions to offer, once a launch; screens hear it as a snapshot.
  void refreshNativeRegions(host, api).catch(() => {})
  let stopped = false
  let stops: Array<() => void> = []
  // What a previous install left in the Keychain is cleared before anything
  // here reads a session from it, then expired records are swept.
  // Bounded, so a stuck store never keeps courier tracking from starting.
  void Promise.race([prepareSecureStorage(host), new Promise(resolve => setTimeout(resolve, 3_000))]).finally(() => {
    if (stopped)
      return
    stops = [
      runNativeCourierLocation(host, api),
      runNativeCourierOffers(host, api),
      runNativeOrderAlerts(host, api),
      restoreNativeBrowserCheckout(host, api),
    ]
  })
  return () => {
    stopped = true
    stopDesktop()
    for (const stop of stops)
      stop()
  }
}

async function prepareSecureStorage(host: NativeCraft): Promise<void> {
  try {
    if (await wipeSecureStorageAfterReinstall(host))
      await host.snapshots?.set?.(SESSION_SNAPSHOT, { signedIn: false, at: Date.now() })
    else
      await forgetSnapshotUser(host)
    await sweepSecureStorage(host)
  }
  catch {
    // The app works the same; only the cleanup waits for the next launch.
  }
}

/**
 * Builds before this one kept the signed-in user (name, email) in the session
 * snapshot, a plain file. Keep what it says about being signed in, drop who.
 */
async function forgetSnapshotUser(host: NativeCraft): Promise<void> {
  const saved = host.snapshots?.get?.(SESSION_SNAPSHOT)
  if (!saved || typeof saved !== 'object' || !('user' in saved))
    return
  const { signedIn, at } = saved as { signedIn?: unknown, at?: unknown }
  await host.snapshots?.set?.(SESSION_SNAPSHOT, { signedIn: signedIn === true, at: typeof at === 'number' ? at : Date.now() })
}
