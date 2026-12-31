import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadMacosDesktop,
  permissionUsageDescriptions,
  renderMacosEntitlements,
  renderMacosInfoPlist,
  validateMacosDesktop,
} from '@stacksjs/desktop-build'
import { compileScreenSource } from '@stacksjs/stx/native'
import desktop from '../../config/desktop'
import {
  checkAllMacPermissions,
  isMacPermissionDeniedError,
  MAC_PERMISSIONS,
  MAC_PRIVACY_SETTINGS_URL,
  macPermissionSettingsUrl,
  normalizePermissionStatus,
  openMacPermissionSettings,
  requestMacPermission,
} from '../../resources/functions/native-mac-permissions'

const ROOT = process.cwd()

describe('Tipami macOS native permissions', () => {
  test('desktop config emits Info.plist usage descriptions and hardened entitlements for Location and Camera', async () => {
    const resolved = (await loadMacosDesktop(ROOT, desktop.macos.version))!
    expect(resolved).toBeTruthy()
    expect(validateMacosDesktop(resolved)).toEqual([])

    const descriptions = permissionUsageDescriptions(resolved)
    expect(descriptions.NSLocationUsageDescription).toContain('nearby kitchens')
    expect(descriptions.NSLocationWhenInUseUsageDescription).toContain('nearby kitchens')
    expect(descriptions.NSCameraUsageDescription).toContain('photo')

    const { xml: plist } = renderMacosInfoPlist(resolved)
    expect(plist).toContain('<key>NSLocationUsageDescription</key>')
    expect(plist).toContain('<key>NSLocationWhenInUseUsageDescription</key>')
    expect(plist).toContain('<key>NSCameraUsageDescription</key>')

    for (const dist of ['developer-id', 'app-store'] as const) {
      const entitlements = renderMacosEntitlements(resolved, dist)
      expect(entitlements).toContain('<key>com.apple.security.personal-information.location</key>')
      expect(entitlements).toContain('<key>com.apple.security.device.camera</key>')
    }
  })

  test('normalizePermissionStatus maps macOS and Craft authorization values cleanly', () => {
    expect(normalizePermissionStatus('granted')).toBe('granted')
    expect(normalizePermissionStatus('authorized')).toBe('granted')
    expect(normalizePermissionStatus('authorizedAlways')).toBe('granted')
    expect(normalizePermissionStatus('authorizedWhenInUse')).toBe('granted')
    expect(normalizePermissionStatus('limited')).toBe('granted')

    expect(normalizePermissionStatus('denied')).toBe('denied')
    expect(normalizePermissionStatus('restricted')).toBe('denied')

    expect(normalizePermissionStatus('undetermined')).toBe('prompt')
    expect(normalizePermissionStatus('notDetermined')).toBe('prompt')
    expect(normalizePermissionStatus('prompt')).toBe('prompt')

    expect(normalizePermissionStatus('unavailable')).toBe('unavailable')
    expect(normalizePermissionStatus('')).toBe('unavailable')
    expect(normalizePermissionStatus(null)).toBe('unavailable')
  })

  test('isMacPermissionDeniedError detects TCC denials without matching unsupported or network errors', () => {
    expect(isMacPermissionDeniedError(Object.assign(new Error('nope'), { code: 'PERMISSION_DENIED' }))).toBe(true)
    expect(isMacPermissionDeniedError({ code: 'AUTHORIZATION_DENIED' })).toBe(true)
    expect(isMacPermissionDeniedError({ code: 'EACCES' })).toBe(true)
    expect(isMacPermissionDeniedError(new Error('Camera denied by user'))).toBe(true)
    expect(isMacPermissionDeniedError(new Error('Location permission denied'))).toBe(true)

    expect(isMacPermissionDeniedError(Object.assign(new Error('unsupported'), { code: 'PERMISSION_UNSUPPORTED' }))).toBe(false)
    expect(isMacPermissionDeniedError(new Error('User cancelled picker'))).toBe(false)
    expect(isMacPermissionDeniedError(new Error('Network timeout'))).toBe(false)
    expect(isMacPermissionDeniedError(null)).toBe(false)
  })

  test('checkAllMacPermissions reads live authorization state and degrades gracefully when unsupported', async () => {
    const liveHost = {
      platform: 'macos',
      location: {
        getAuthorization: async () => ({
          authorizationStatus: 'authorizedWhenInUse',
          accuracyAuthorization: 'fullAccuracy',
        }),
      },
      push: {
        getPermissionStatus: async () => 'undetermined',
      },
      permissions: {
        check: async (name: string) => (name === 'camera' ? 'denied' : 'undetermined'),
      },
    } as unknown as NativeCraft

    expect(await checkAllMacPermissions(liveHost)).toEqual({
      location: 'granted',
      notifications: 'prompt',
      camera: 'denied',
    })

    const unsupportedHost = {
      platform: 'macos',
      permissions: {
        check: async () => {
          throw Object.assign(new Error('unsupported'), { code: 'PERMISSION_UNSUPPORTED' })
        },
      },
    } as unknown as NativeCraft

    expect(await checkAllMacPermissions(unsupportedHost)).toEqual({
      location: 'unavailable',
      notifications: 'unavailable',
      camera: 'unavailable',
    })
  })

  test('requestMacPermission triggers the matching native request and returns normalized status', async () => {
    const requested: string[] = []
    const host = {
      platform: 'macos',
      push: {
        requestPermission: async () => {
          requested.push('push')
          return 'granted'
        },
      },
      permissions: {
        check: async () => 'undetermined',
        request: async (name: string) => {
          requested.push(name)
          return name === 'camera' ? 'denied' : 'granted'
        },
      },
    } as unknown as NativeCraft

    expect(await requestMacPermission(host, 'location')).toBe('granted')
    expect(await requestMacPermission(host, 'notifications')).toBe('granted')
    expect(await requestMacPermission(host, 'camera')).toBe('denied')
    expect(requested).toEqual(['location', 'push', 'camera'])

    const fallbackLocationHost = {
      platform: 'macos',
      location: {
        getCurrentPosition: async () => {
          throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' })
        },
      },
    } as unknown as NativeCraft

    expect(await requestMacPermission(fallbackLocationHost, 'location')).toBe('denied')
  })

  test('openMacPermissionSettings opens exact macOS Privacy & Security panes with fallback', async () => {
    expect(MAC_PERMISSIONS.map(item => item.id)).toEqual(['location', 'notifications', 'camera'])
    expect(macPermissionSettingsUrl('location')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices')
    expect(macPermissionSettingsUrl('notifications')).toBe('x-apple.systempreferences:com.apple.preference.notifications')
    expect(macPermissionSettingsUrl('camera')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_Camera')
    expect(macPermissionSettingsUrl()).toBe(MAC_PRIVACY_SETTINGS_URL)

    const opened: string[] = []
    const directHost = {
      platform: 'macos',
      linking: {
        openURL: async (url: string) => {
          opened.push(url)
          return true
        },
      },
    } as unknown as NativeCraft

    expect(await openMacPermissionSettings(directHost, 'location')).toBe(true)
    expect(await openMacPermissionSettings(directHost, 'notifications')).toBe(true)
    expect(await openMacPermissionSettings(directHost, 'camera')).toBe(true)
    expect(opened).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices',
      'x-apple.systempreferences:com.apple.preference.notifications',
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
    ])

    const fallbackOpened: string[] = []
    const fallbackHost = {
      platform: 'macos',
      linking: {
        openURL: async (url: string) => {
          fallbackOpened.push(url)
          return url === MAC_PRIVACY_SETTINGS_URL
        },
      },
    } as unknown as NativeCraft

    expect(await openMacPermissionSettings(fallbackHost, 'camera')).toBe(true)
    expect(fallbackOpened).toEqual([
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
      MAC_PRIVACY_SETTINGS_URL,
    ])
  })

  test('NativeMacPermissionsCard and wired native screens compile cleanly into Craft native IR', async () => {
    const cardCompiled = await compileScreenSource(
      '<View><NativeMacPermissionsCard /></View>',
      join(ROOT, 'resources/native/_MacPermissionsCheck.stx'),
      { root: ROOT, componentsDir: join(ROOT, 'resources/components') },
    )
    expect(cardCompiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')).toEqual([])
    const cardJson = JSON.stringify(cardCompiled.document)
    expect(cardJson).toContain('native-mac-permissions')
    expect(cardJson).toContain('mac-permissions-refresh')
    expect(cardJson).toContain('mac-permissions-open-privacy')

    const screens: Record<string, string[]> = {
      Account: ['native-mac-permissions'],
      Discover: ['native-discover-location-denied', 'native-discover-location-settings'],
      Courier: ['native-courier-alerts-settings', 'native-courier-location-settings'],
      Track: ['native-track-camera-settings'],
    }

    for (const [screen, expectedIds] of Object.entries(screens)) {
      const screenPath = join(ROOT, 'resources/native', `${screen}.stx`)
      const compiled = await compileScreenSource(readFileSync(screenPath, 'utf8'), screenPath, {
        root: ROOT,
        componentsDir: join(ROOT, 'resources/components'),
      })
      const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
      expect({ screen, unexpected }).toEqual({ screen, unexpected: [] })
      const serialized = JSON.stringify(compiled.document)
      for (const id of expectedIds)
        expect({ screen, id, found: serialized.includes(`"${id}"`) }).toEqual({ screen, id, found: true })
    }
  }, 60_000)
})
