import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileNativeBundle, compileScreenSource } from '@stacksjs/stx/native'
import {
  DESKTOP_SETTINGS_WINDOW,
  openDesktopSettingsWindow,
} from '../../resources/functions/native-desktop'
import { createScreenLoader, mountNativeScreen } from '../support/native-screen'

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

  test('says so when the Mac refuses a change, and clears it once one goes through', async () => {
    const refuse = async () => { throw new Error('The Mac refused') }
    let refusing = true
    const idle = { currentVersion: '1.0.0', selfUpdating: true, state: 'idle' }
    const screen = mountNativeScreen(await createScreenLoader()('Settings'), 'Settings', {
      platform: 'macos',
      appURL: 'https://tipami.example.invalid',
      apiBase: 'https://tipami.example.invalid',
      api: () => ({ data: null }),
      snapshotWrite: refuse,
      craft: {
        desktop: {
          appearance: { get: async () => 'system', set: async (mode: string) => refusing ? refuse() : mode },
          launchAtLogin: { get: async () => ({ enabled: false, supported: true, status: 'notRegistered' }), set: refuse },
        },
        updater: { status: async () => idle, check: refuse, install: refuse, relaunch: refuse, onChange: () => () => {} },
      },
    })
    const notSaved = 'That change could not be saved. Try again.'
    const said = (text: string) => screen.texts().filter(entry => entry === text).length
    const picker = (label: string) => screen.ofType('Picker').find(node => JSON.stringify(node.props.items).includes(label))!
    try {
      await screen.waitFor(() => screen.ofType('Button').some(node => node.props.title === 'Check Now'), 'the updater status')
      expect(said(notSaved)).toBe(0)

      screen.press(picker('"dark"'), 'onValueChange', { value: 'dark' })
      await screen.waitFor(() => said(notSaved) === 1, 'the appearance that was not saved')
      expect(picker('"dark"').props.value).toBe('system')

      refusing = false
      screen.press(picker('"dark"'), 'onValueChange', { value: 'light' })
      await screen.waitFor(() => said(notSaved) === 0, 'the appearance that was saved')
      expect(picker('"dark"').props.value).toBe('light')

      screen.press(picker('"nl"'), 'onValueChange', { value: 'nl' })
      await screen.waitFor(() => said(notSaved) === 1, 'the language that was not saved')
      expect(picker('"nl"').props.value).toBe('system')

      screen.press(screen.ofType('Switch')[0]!, 'onValueChange', { value: true })
      // The language's message is still up, so its text cannot mark the end of this change.
      await screen.settle()
      expect(said(notSaved)).toBe(1)
      expect(screen.ofType('Switch')[0]!.props).toMatchObject({ value: false, disabled: false })

      screen.press(screen.ofType('Button').find(node => node.props.title === 'Check Now')!)
      await screen.waitFor(() => said('The update could not be completed. Try again.') === 1, 'the update that failed')
    }
    finally {
      screen.unmount()
    }
  }, 60_000)
})
