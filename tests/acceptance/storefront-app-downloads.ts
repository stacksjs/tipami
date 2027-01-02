import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { tipamiQrSvg } from '../../app/Shared/tipami-qr'
import { appDownloadUrl, appDownloadVariables } from '../../config/downloads'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
const qrOrigin = new URL(Bun.argv[3] ?? site.origin).origin
const expected = Object.entries(appDownloadVariables).map(([platform, variable]) => ({
  platform,
  url: appDownloadUrl(Bun.env[variable]) ?? null,
}))
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })

const visitors = [
  { locale: 'en', platform: 'ios', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1' },
  { locale: 'de', platform: 'android', userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 Chrome/142.0 Mobile Safari/537.36' },
  { locale: 'nl', platform: 'desktop', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 13_7) AppleWebKit/537.36 Chrome/142.0 Safari/537.36' },
] as const

try {
  for (const { locale, platform, userAgent } of visitors) {
    const prefix = locale === 'en' ? '' : `/${locale}`
    const homePath = `${prefix}/#get-the-app`
    await cdp.send('Emulation.setUserAgentOverride', { userAgent })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: platform !== 'desktop' })
    await cdp.send('Page.navigate', { url: site.origin + homePath })
    await waitFor(() => cdp.evaluate(`document.documentElement?.lang === ${JSON.stringify(locale)} && !!document.querySelector('#get-the-app [data-testid="app-download-web"]')`),
      20_000, { label: `the ${locale} app download section has an ordering link` })

    const available = expected.some(entry => entry.platform === platform && entry.url)
    if (available) {
      await waitFor(() => cdp.evaluate(`!!document.querySelector('#get-the-app [data-platform="${platform}"][data-recommended="true"]')`),
        10_000, { label: `the download for ${platform} is recommended` })
    }

    const state = await cdp.evaluate<{
      web: string
      linkHeight: number
      releases: string
      cards: { platform: string, url: string | null, unavailable: boolean }[]
      fallbacks: string[]
      recommendations: string[]
      qrPaths: string[]
      qrStacks: boolean
    }>(`(() => {
      const section = document.querySelector('#get-the-app')
      const link = section.querySelector('[data-testid="app-download-web"]')
      return {
        web: link.getAttribute('href'),
        linkHeight: link.getBoundingClientRect().height,
        releases: section.querySelector('a[href*="github.com/stacksjs/tipami/releases/"]').getAttribute('href'),
        cards: Array.from(section.querySelectorAll('[data-platform]'), card => ({
          platform: card.dataset.platform,
          url: card.querySelector('.app-download-status') ? null : card.querySelector('a')?.getAttribute('href') ?? null,
          unavailable: !!card.querySelector('.app-download-status'),
        })),
        fallbacks: Array.from(section.querySelectorAll('[data-platform]:has(.app-download-status)'), card => card.querySelector('a')?.getAttribute('href')),
        recommendations: Array.from(section.querySelectorAll('[data-recommended="true"]'), card => card.dataset.platform),
        qrPaths: Array.from(section.querySelectorAll('.app-download-qr-frame svg path'), path => path.getAttribute('d')),
        qrStacks: section.querySelector('.app-download-qr-title').getBoundingClientRect().top
          >= section.querySelector('.app-download-qr-frame').getBoundingClientRect().bottom,
      }
    })()`)
    assert.equal(state.web, `${prefix}/discover`)
    assert.ok(state.linkHeight >= 44, 'The web ordering link has a mobile tap target')
    assert.equal(state.releases, 'https://github.com/stacksjs/tipami/releases/latest')
    assert.deepEqual(state.cards, expected.map(entry => ({ ...entry, unavailable: entry.url === null })))
    assert.deepEqual(state.fallbacks, expected.filter(entry => entry.url === null).map(() => `${prefix}/discover`), 'A platform without an app offers web ordering instead')
    assert.deepEqual(state.recommendations, available ? [platform] : [])
    assert.ok(state.qrStacks, 'The QR instructions sit below the code at 320 pixels')
    const qrPaths = [...tipamiQrSvg(qrOrigin + homePath, { size: 152, margin: 2 }).matchAll(/<path\b[^>]*\bd="([^"]+)"/g)].map(match => match[1])
    assert.ok(qrPaths.length > 0)
    assert.deepEqual(state.qrPaths, qrPaths, `The QR code opens the canonical ${locale} download section`)
  }

  await click(cdp, '[data-testid="app-download-web"]')
  await waitFor(() => cdp.evaluate(`location.pathname === '/nl/discover' && !!document.querySelector('main .discover-search')`),
    20_000, { label: 'the mobile download section opens Dutch Discover directly' })
  console.log('Verified the app links, QR destinations, and direct web ordering on the English, German, and Dutch storefronts.')
}
finally {
  await close()
}
