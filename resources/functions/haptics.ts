/**
 * A light tap under the finger when a control is pressed, on the phone apps.
 *
 * Craft puts `craft` on the page's global scope in the iOS and Android shells
 * and nowhere else, so on the web this does nothing. Shared components call
 * it rather than each reaching for the global with its own cast.
 */
interface HapticsHost {
  craft?: {
    haptics?: {
      selection?: () => unknown
      notification?: (kind: 'success' | 'warning' | 'error') => unknown
    }
  }
}

const host = (): HapticsHost['craft'] => (globalThis as HapticsHost).craft

/** A choice was made: a tab, a chip, a day switched on. */
export function selectionHaptic(): void {
  void host()?.haptics?.selection?.()
}

/** Something finished: saved, sent, ordered. */
export function successHaptic(): void {
  void host()?.haptics?.notification?.('success')
}
