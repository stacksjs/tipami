import type { NativeApiHost } from './native-api'
import { noteSecureKey, SECURE_LIFETIMES } from './native-secure-keys'

/**
 * The dine-in tab secret on the phone.
 *
 * The printed table code only opens a tab; reading it, ordering on it and
 * settling it need the tab's secret (see `app/Actions/Dine/tables.ts`). The app
 * keeps the secret for each table code in secure storage and sends it as
 * `X-Tab-Secret`. A new tab at the same table comes with a new secret, which
 * replaces the stored one.
 */
const key = (code: string) => `tipami.tab:${code}`

export async function readTabSecret(host: NativeApiHost, code: string): Promise<string> {
  try {
    const stored = await Promise.resolve(host.secureStorage?.get(key(code)))
    return typeof stored === 'string' && /^[\w-]{20,100}$/.test(stored) ? stored : ''
  }
  catch {
    return ''
  }
}

export async function saveTabSecret(host: NativeApiHost, code: string, secret: unknown): Promise<void> {
  if (typeof secret !== 'string' || !/^[\w-]{20,100}$/.test(secret))
    return
  try {
    await Promise.resolve(host.secureStorage?.set?.(key(code), secret))
    await noteSecureKey(host, key(code), SECURE_LIFETIMES.tabSecret)
  }
  catch {
    // Without storage the next request asks again, and is told to join.
  }
}

export function tabSecretHeaders(secret: string): Record<string, string> {
  return secret ? { 'X-Tab-Secret': secret } : {}
}
