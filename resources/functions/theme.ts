export type ThemePreference = 'system' | 'light' | 'dark'

interface StorefrontAppearance {
  resolve: () => { colorMode: ThemePreference }
  setColorMode: (mode: ThemePreference) => { colorMode: ThemePreference }
}

// The storefront head installs this runtime before loading the stylesheet.
const host = globalThis as typeof globalThis & { __stxAppearance?: StorefrontAppearance }

export function readThemePreference(): ThemePreference {
  return host.__stxAppearance?.resolve().colorMode ?? 'system'
}

export function applyThemePreference(mode: ThemePreference): ThemePreference {
  return host.__stxAppearance?.setColorMode(mode).colorMode ?? 'system'
}

export function cycleThemePreference(current: ThemePreference): ThemePreference {
  const next: ThemePreference = current === 'system' ? 'dark' : current === 'dark' ? 'light' : 'system'
  return applyThemePreference(next)
}
