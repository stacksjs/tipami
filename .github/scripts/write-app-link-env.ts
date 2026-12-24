import { appendFileSync } from 'node:fs'
import process from 'node:process'
import { androidAssetLinks } from '../../app/Actions/Mobile/asset-links'

/**
 * The Android signing certificate `/.well-known/assetlinks.json` names, for
 * the production `.env`. A malformed one stops the deploy; on the server it
 * would be an error on every request for the file.
 */
export function appLinkEnv(env: Record<string, string | undefined>): string {
  const statements = androidAssetLinks(env.ANDROID_APP_LINK_CERT_SHA256 ?? '')
  return statements ? `ANDROID_APP_LINK_CERT_SHA256=${statements[0]!.target.sha256_cert_fingerprints.join(',')}\n` : ''
}

if (import.meta.main) {
  try {
    const line = appLinkEnv(process.env)
    if (line)
      appendFileSync('.env', line)
    else
      console.warn('::warning title=Android links open the browser::Set ANDROID_APP_LINK_CERT_SHA256 to the app signing certificate from Play Console.')
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `android_links=${Boolean(line)}\n`)
  }
  catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'The Android certificate is not valid.'}`)
    process.exit(1)
  }
}
