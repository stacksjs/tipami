import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileNativeBundle, compileScreenSource } from '@stacksjs/stx/native'
import {
  DESKTOP_SETTINGS_WINDOW,
  openDesktopSettingsWindow,
} from '../../resources/functions/native-desktop'

const ROOT = process.cwd()

describe('Tipami macOS Apple System Settings window', () => {
  test('openDesktopSettingsWindow opens the dedicated Settings window on macOS and falls back to /account elsewhere', async () => {
    const opened: Array<Record<string, unknown>> = []
    const macHost = {
      platform: 'macos',
      desktop: {
        openWindow: async (options: Record<string, unknown>) => {
          opened.push(options)
          return { name: String(options.name) }
        },
      },
      navigation: {
        push: () => { throw new Error('Should open dedicated Settings window on macOS') },
        open: (path: string) => path,
      },
    } as unknown as NativeCraft

    expect(await openDesktopSettingsWindow(macHost)).toBe(true)
    expect(await openDesktopSettingsWindow(macHost, 'permissions')).toBe(true)
    expect(opened).toEqual([
      { ...DESKTOP_SETTINGS_WINDOW, params: undefined },
      { ...DESKTOP_SETTINGS_WINDOW, params: { pane: 'permissions' } },
    ])

    const pushed: Array<{ screen: string, params?: Record<string, unknown> }> = []
    const fallbackHost = {
      platform: 'macos',
      desktop: {
        openWindow: async () => { throw new Error('Window unavailable') },
      },
      navigation: {
        push: (screen: string, params?: Record<string, unknown>) => {
          pushed.push({ screen, params })
          return screen
        },
        open: (path: string) => path,
      },
    } as unknown as NativeCraft

    expect(await openDesktopSettingsWindow(fallbackHost)).toBe(false)
    expect(pushed).toEqual([{ screen: 'Account', params: {} }])
  })

  test('every word the window is given comes in the reader\'s language', () => {
    const source = readFileSync(join(ROOT, 'resources/native/Settings.stx'), 'utf8')
    const fixed: string[] = []
    for (const [tag, name] of source.matchAll(/<(Settings\w+)(?:"[^"]*"|[^>"])*>/g)) {
      for (const [, attribute, words] of tag.matchAll(/\s(title|label|header|description|searchPlaceholder)="([^"]*)"/g)) {
        if (!new RegExp(`\\s:${attribute}="`).test(tag))
          fixed.push(`${name} ${attribute}: ${words}`)
      }
    }
    expect(fixed).toEqual([])
  })

  test('Settings.stx compiles cleanly into Craft native IR using the Apple System Settings sidebar pattern', async () => {
    const screenPath = join(ROOT, 'resources/native/Settings.stx')
    const source = readFileSync(screenPath, 'utf8')

    // Standardize on Apple System Settings sidebar window, never top-toolbar Preferences.
    expect(source).toContain('<SettingsWindow')
    expect(source).not.toContain('style="toolbar"')

    const compiled = await compileScreenSource(source, screenPath, {
      root: ROOT,
      componentsDir: join(ROOT, 'resources/components'),
    })
    const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpected).toEqual([])

    const serialized = JSON.stringify(compiled.document)
    expect(serialized).toContain('native-macos-settings-screen')
    expect(serialized).toContain('tipami-macos-settings')
    expect(serialized).toContain('settings-item-general')
    expect(serialized).toContain('settings-item-permissions')
    expect(serialized).toContain('settings-item-account')
    expect(serialized).toContain('settings-item-about')
    expect(serialized).toContain('"type":"Picker"')
    expect(serialized).toContain('"type":"Switch"')

    const bundle = await compileNativeBundle({
      screens: { Settings: screenPath },
      initialScreen: 'Settings',
      root: ROOT,
      componentsDir: join(ROOT, 'resources/components'),
    })
    expect(bundle.code.length).toBeGreaterThan(0)
  }, 60_000)
})
