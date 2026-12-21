import mobile from '../../../config/mobile'

/**
 * `/.well-known/assetlinks.json`: the file Android reads to verify that
 * https://tipami.org links may open the Tipami app (config/mobile.ts
 * `android.appLinks`). Without it Android never verifies the links, and every
 * one opens in the browser.
 *
 * The statement names the package and the SHA-256 of the certificate the
 * installed app is signed with. With Play App Signing that is Google's app
 * signing key, shown in Play Console (Setup, App signing), not the upload key
 * the release workflow signs the bundle with, so it cannot be derived from
 * this repository: it is configured as `ANDROID_APP_LINK_CERT_SHA256`. Several
 * certificates (the app signing key and the upload key, for a build installed
 * outside Play) go in one value, separated by commas or spaces.
 */

const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/

/** `AB:CD:…` from either that form or plain hex; null when it is not a SHA-256. */
export function normalizeCertFingerprint(value: string): string | null {
  const hex = value.trim().replaceAll(':', '').toUpperCase()
  if (!/^[0-9A-F]{64}$/.test(hex))
    return null
  const formatted = hex.match(/.{2}/g)!.join(':')
  return FINGERPRINT.test(formatted) ? formatted : null
}

export interface AssetLinkStatement {
  relation: string[]
  target: { namespace: 'android_app', package_name: string, sha256_cert_fingerprints: string[] }
}

/**
 * The statements to serve, or null when no valid fingerprint is configured
 * (a list without one would verify nothing, so the file is not served).
 * Throws on a malformed value so a typo is a visible error, not a silent 404.
 */
export function androidAssetLinks(configured: string | undefined = process.env.ANDROID_APP_LINK_CERT_SHA256): AssetLinkStatement[] | null {
  const entries = String(configured ?? '').split(/[\s,]+/).filter(Boolean)
  if (!entries.length)
    return null
  const fingerprints = entries.map((entry) => {
    const fingerprint = normalizeCertFingerprint(entry)
    if (!fingerprint)
      throw new Error('ANDROID_APP_LINK_CERT_SHA256 must list SHA-256 certificate fingerprints (64 hex digits, colons optional).')
    return fingerprint
  })
  return [{
    relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
    target: {
      namespace: 'android_app',
      package_name: mobile.android.packageName,
      sha256_cert_fingerprints: [...new Set(fingerprints)],
    },
  }]
}

export function getAndroidAssetLinks() {
  const statements = androidAssetLinks()
  if (!statements)
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  return new Response(JSON.stringify(statements), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
  })
}
