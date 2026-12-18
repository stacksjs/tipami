import type { NativeCraft } from '@stacksjs/stx/native'
import { floatingActions } from '@stacksjs/stx/native/floating-actions'
import type { NativeApi } from './native-api'
import { onNativeSessionChange } from './native-api'
import { onNativeLanguageChange } from './native-language'

/**
 * Reads the total item count across every active store cart in native secure
 * storage so both `watchNativeCartAccessory` and `<FloatingSearchBar>` share
 * one source of truth for the cart badge.
 */
export async function readNativeCartCount(
  craft: NativeCraft,
  api: NativeApi,
): Promise<number> {
  try {
    let totalCount = 0
    const buyer = await api.bindExistingSession().catch(() => null)
    if (buyer) {
      const raw = await craft.secureStorage?.get?.(`tipami.carts.index:${api.origin}:${buyer.scope}`)
      if (typeof raw === 'string' && raw) {
        const list = JSON.parse(raw)
        if (Array.isArray(list)) {
          for (const entry of list)
            totalCount += Math.max(0, Number(entry?.itemCount || 0))
        }
      }
    }
    return totalCount
  }
  catch {
    return 0
  }
}

// Each mounted tab owns its pending read. A previous visit or buyer must
// never publish a late count over a more recent one.
export function watchNativeCartCount(craft: NativeCraft, api: NativeApi, render: (count: number) => void): () => void {
  let version = 0
  let visible = false

  function refresh() {
    const read = ++version
    void readNativeCartCount(craft, api).then((count) => {
      if (read === version)
        render(count)
    })
  }

  function appear() {
    if (!visible) {
      visible = true
      refresh()
    }
  }

  const stopAppear = craft.navigation.onAppear(appear)
  const stopDisappear = craft.navigation.onDisappear(() => {
    visible = false
    version++
  })
  const stopSession = onNativeSessionChange(craft, () => {
    version++
    render(0)
    if (craft.navigation.isFocused())
      refresh()
  })
  if (craft.navigation.isFocused())
    appear()
  return () => {
    version++
    stopSession()
    stopDisappear()
    stopAppear()
  }
}

/**
 * Updates the native Cart button with the count across all carts. On Android
 * it floats above the tabs (`layout: 'horizontal'`) so showing it never moves
 * the tab touch targets; on iOS it sits beside the floating bottom bar.
 */
export function watchNativeCartAccessory(craft: NativeCraft, api: NativeApi, label: () => string): () => void {
  let totalCount = 0
  function render() {
    const title = label()
    craft.navigation.setOptions({
      tabAccessory: floatingActions([{
        path: '/carts',
        label: title,
        symbol: 'cart.fill',
        badge: totalCount,
        accessibilityLabel: totalCount > 0 ? `${title}, ${totalCount}` : title,
      }], craft.platform === 'android' ? 'horizontal' : 'beside'),
    })
  }
  const stopCount = watchNativeCartCount(craft, api, (count) => {
    totalCount = count
    render()
  })
  const stopLanguage = onNativeLanguageChange(craft, render)
  return () => {
    stopLanguage()
    stopCount()
  }
}

/** Clears the trailing cart accessory on screens where the user is already viewing carts. */
export function clearNativeCartAccessory(craft: NativeCraft): void {
  try {
    const navOptions = craft.navigation?.setOptions as ((_opts: Record<string, unknown>) => void) | undefined
    navOptions?.({ tabAccessory: null })
  }
  catch {}
}
