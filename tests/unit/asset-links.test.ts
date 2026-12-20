import { afterEach, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import mobile from '../../config/mobile'
import server from '../../config/server'
import registry from '../../app/Routes'
import { androidAssetLinks, normalizeCertFingerprint } from '../../app/Actions/Mobile/asset-links'

/**
 * Android verifies App Links by fetching /.well-known/assetlinks.json from the
 * host the app claims. The file names the package and the signing certificate.
 */
const appSigning = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
const uploadHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

afterEach(() => {
  delete process.env.ANDROID_APP_LINK_CERT_SHA256
})

describe('Android asset links', () => {
  test('normalizes fingerprints and refuses anything that is not a SHA-256', () => {
    expect(normalizeCertFingerprint(appSigning.toLowerCase())).toBe(appSigning)
    expect(normalizeCertFingerprint(uploadHex)).toBe(uploadHex.toUpperCase().match(/.{2}/g)!.join(':'))
    expect(normalizeCertFingerprint('AA:BB')).toBeNull()
    expect(() => androidAssetLinks('not-a-fingerprint')).toThrow('ANDROID_APP_LINK_CERT_SHA256')
  })

  test('names the app package and every configured certificate', () => {
    expect(androidAssetLinks('')).toBeNull()
    const [statement] = androidAssetLinks(`${appSigning}, ${uploadHex} ${appSigning}`)!
    expect(statement!.relation).toContain('delegate_permission/common.handle_all_urls')
    expect(statement!.target).toEqual({
      namespace: 'android_app',
      package_name: mobile.android.packageName,
      sha256_cert_fingerprints: [appSigning, normalizeCertFingerprint(uploadHex)],
    })
  })

  test('is served as JSON at the site root, and forwarded there by the views server', async () => {
    expect(registry).toMatchObject({ api: 'api', web: 'web' })
    expect(server.proxy?.paths).toContain('/.well-known/assetlinks.json')
    await import('../../routes/web')

    const missing = await route.handleRequest(new Request('http://localhost/.well-known/assetlinks.json'))
    expect(missing.status).toBe(404)

    process.env.ANDROID_APP_LINK_CERT_SHA256 = appSigning
    const served = await route.handleRequest(new Request('http://localhost/.well-known/assetlinks.json'))
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('application/json')
    expect(await served.json()).toEqual(androidAssetLinks(appSigning) as unknown as object)
  })
})
