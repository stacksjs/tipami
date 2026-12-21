import type { NativeCraft } from '@stacksjs/stx/native'

/**
 * macOS native permissions manager for Tipami Desktop.
 *
 * Follows the Rex.app "Settings -> This Mac -> Permissions" model:
 * - Lists every macOS TCC permission Tipami uses (Location, Notifications, Camera)
 * - Checks live authorization state without triggering unsolicited prompts
 * - Only prompts when the user explicitly clicks Allow or uses a feature
 * - Deep-links directly to the exact macOS System Settings Privacy & Security pane
 *   via Craft's allowlisted `x-apple.systempreferences:` scheme when denied or
 *   when the user wants to review system access
 */

export type MacPermissionId = 'location' | 'notifications' | 'camera'

export type MacPermissionStatus = 'granted' | 'prompt' | 'denied' | 'unavailable'

export interface MacPermissionDescriptor {
  readonly id: MacPermissionId
  readonly symbol: string
  readonly titleKey: string
  readonly descriptionKey: string
  readonly settingsUrl: string
}

export const MAC_PRIVACY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security'

export const MAC_PERMISSIONS: readonly MacPermissionDescriptor[] = [
  {
    id: 'location',
    symbol: 'location.fill',
    titleKey: 'desktop_app.permissions_location_title',
    descriptionKey: 'desktop_app.permissions_location_desc',
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices',
  },
  {
    id: 'notifications',
    symbol: 'bell.badge.fill',
    titleKey: 'desktop_app.permissions_notifications_title',
    descriptionKey: 'desktop_app.permissions_notifications_desc',
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.notifications',
  },
  {
    id: 'camera',
    symbol: 'camera.fill',
    titleKey: 'desktop_app.permissions_camera_title',
    descriptionKey: 'desktop_app.permissions_camera_desc',
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
  },
] as const

export type MacPermissionsSnapshot = Record<MacPermissionId, MacPermissionStatus>

export function defaultMacPermissionsSnapshot(): MacPermissionsSnapshot {
  return {
    location: 'unavailable',
    notifications: 'unavailable',
    camera: 'unavailable',
  }
}

export function normalizePermissionStatus(raw: unknown): MacPermissionStatus {
  if (typeof raw !== 'string')
    return 'unavailable'
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === 'granted'
    || normalized === 'authorized'
    || normalized === 'authorizedalways'
    || normalized === 'authorizedwheninuse'
    || normalized === 'limited'
  ) {
    return 'granted'
  }
  if (normalized === 'denied' || normalized === 'restricted')
    return 'denied'
  if (normalized === 'undetermined' || normalized === 'notdetermined' || normalized === 'prompt')
    return 'prompt'
  return 'unavailable'
}

function readErrorCode(cause: unknown): string {
  if (cause && typeof cause === 'object' && 'code' in cause) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string')
      return code.trim()
  }
  return ''
}

function readErrorMessage(cause: unknown): string {
  if (typeof cause === 'string')
    return cause
  if (cause instanceof Error)
    return cause.message
  if (cause && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { message?: unknown }).message
    if (typeof message === 'string')
      return message
  }
  return ''
}

export function isMacPermissionDeniedError(cause: unknown): boolean {
  const code = readErrorCode(cause)
  if (code) {
    if (/^PERMISSION_UNSUPPORTED$/i.test(code))
      return false
    if (/^(PERMISSION_DENIED|AUTHORIZATION_DENIED|NOT_AUTHORIZED|DENIED|RESTRICTED|EACCES|EPERM)$/i.test(code))
      return true
  }
  const message = readErrorMessage(cause)
  if (!message)
    return false
  return /\b(permission\s+denied|denied\s+permission|not\s+authorized|authorization\s+denied|access\s+denied|location\s+denied|camera\s+denied)\b/i.test(message)
}

export function macPermissionSettingsUrl(id?: MacPermissionId): string {
  if (!id)
    return MAC_PRIVACY_SETTINGS_URL
  return MAC_PERMISSIONS.find(item => item.id === id)?.settingsUrl ?? MAC_PRIVACY_SETTINGS_URL
}

async function safeCheckPermission(
  craft: NativeCraft | undefined | null,
  name: string,
): Promise<MacPermissionStatus | null> {
  if (typeof craft?.permissions?.check !== 'function')
    return null
  try {
    return normalizePermissionStatus(await craft.permissions.check(name))
  }
  catch {
    return null
  }
}

export async function checkMacPermission(
  craft: NativeCraft | undefined | null,
  id: MacPermissionId,
): Promise<MacPermissionStatus> {
  if (!craft)
    return 'unavailable'

  if (id === 'location') {
    if (typeof craft.location?.getAuthorization === 'function') {
      try {
        const auth = await craft.location.getAuthorization()
        const status = normalizePermissionStatus(auth?.authorizationStatus)
        if (status !== 'unavailable')
          return status
      }
      catch {}
    }
    const viaBridge = await safeCheckPermission(craft, 'location')
    if (viaBridge !== null)
      return viaBridge
    return 'unavailable'
  }

  if (id === 'notifications') {
    if (typeof craft.push?.getPermissionStatus === 'function') {
      try {
        const status = normalizePermissionStatus(await craft.push.getPermissionStatus())
        if (status !== 'unavailable')
          return status
      }
      catch {}
    }
    const viaBridge = await safeCheckPermission(craft, 'notifications')
    if (viaBridge !== null)
      return viaBridge
    return 'unavailable'
  }

  const viaBridge = await safeCheckPermission(craft, 'camera')
  if (viaBridge !== null)
    return viaBridge
  return 'unavailable'
}

export async function checkAllMacPermissions(
  craft: NativeCraft | undefined | null,
): Promise<MacPermissionsSnapshot> {
  const [location, notifications, camera] = await Promise.all([
    checkMacPermission(craft, 'location'),
    checkMacPermission(craft, 'notifications'),
    checkMacPermission(craft, 'camera'),
  ])
  return { location, notifications, camera }
}

export async function requestMacPermission(
  craft: NativeCraft | undefined | null,
  id: MacPermissionId,
): Promise<MacPermissionStatus> {
  if (!craft)
    return 'unavailable'

  if (id === 'location') {
    if (typeof craft.permissions?.request === 'function') {
      try {
        return normalizePermissionStatus(await craft.permissions.request('location'))
      }
      catch (cause) {
        if (isMacPermissionDeniedError(cause))
          return 'denied'
      }
    }
    if (typeof craft.location?.getCurrentPosition === 'function') {
      try {
        await craft.location.getCurrentPosition({ timeout: 10_000 })
        return 'granted'
      }
      catch (cause) {
        if (isMacPermissionDeniedError(cause))
          return 'denied'
      }
    }
    return checkMacPermission(craft, 'location')
  }

  if (id === 'notifications') {
    if (typeof craft.push?.requestPermission === 'function') {
      try {
        return normalizePermissionStatus(await craft.push.requestPermission())
      }
      catch (cause) {
        if (isMacPermissionDeniedError(cause))
          return 'denied'
      }
    }
    if (typeof craft.permissions?.request === 'function') {
      try {
        return normalizePermissionStatus(await craft.permissions.request('notifications'))
      }
      catch (cause) {
        if (isMacPermissionDeniedError(cause))
          return 'denied'
      }
    }
    return checkMacPermission(craft, 'notifications')
  }

  if (typeof craft.permissions?.request === 'function') {
    try {
      return normalizePermissionStatus(await craft.permissions.request('camera'))
    }
    catch (cause) {
      if (isMacPermissionDeniedError(cause))
        return 'denied'
    }
  }
  return checkMacPermission(craft, 'camera')
}

export async function openMacPermissionSettings(
  craft: NativeCraft | undefined | null,
  id?: MacPermissionId,
): Promise<boolean> {
  if (!craft)
    return false

  const openUrl = typeof craft.linking?.openURL === 'function'
    ? craft.linking.openURL.bind(craft.linking)
    : typeof craft.openURL === 'function'
      ? craft.openURL.bind(craft)
      : null

  const targetUrl = macPermissionSettingsUrl(id)
  if (openUrl) {
    try {
      if (await openUrl(targetUrl))
        return true
    }
    catch {}
    if (targetUrl !== MAC_PRIVACY_SETTINGS_URL) {
      try {
        if (await openUrl(MAC_PRIVACY_SETTINGS_URL))
          return true
      }
      catch {}
    }
  }

  if (id === 'notifications' && typeof craft.push?.openSettings === 'function') {
    try {
      if (await craft.push.openSettings())
        return true
    }
    catch {}
  }

  if (typeof craft.permissions?.openSettings === 'function') {
    try {
      await craft.permissions.openSettings()
      return true
    }
    catch {}
  }

  return false
}
