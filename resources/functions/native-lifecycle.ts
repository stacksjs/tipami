import type { NativeCraft } from '@stacksjs/stx/native'

/** Run `callback` when the app comes back from the background to the screen in front. */
export function onNativeReopen(craft: NativeCraft, callback: () => void): () => void {
  let left = false
  return craft.lifecycle?.onStateChange?.((state) => {
    if (state === 'background') {
      left = true
    }
    else if (state === 'active' && left) {
      left = false
      if (craft.navigation.isFocused())
        callback()
    }
  }) ?? (() => {})
}
