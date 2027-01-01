import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { photoFor } from '../../app/Actions/Business/imagery'
import { personMark } from '../../app/Actions/Social/profile'
import { tipamiQrDataUri, tipamiQrSvg } from '../../app/Shared/tipami-qr'
import searchEngineConfig from '../../config/search-engine'

const root = join(import.meta.dir, '../..')

describe('Storefront visual polish, branded QR, avatars, farm uniqueness, and SearchHQ', () => {
  test('tipamiQrSvg and tipamiQrDataUri emit crisp data modules, rounded finders, and the Tipami center mark', () => {
    const svg = tipamiQrSvg('https://tipami.org/#get-the-app', { size: 152, title: 'Scan on your phone' })
    expect(svg).toContain('<svg')
    expect(svg).toContain('<path fill="#1b1a18"')
    expect(svg).toContain('rx="1.2"')
    expect(svg).toContain('fill="#fa5f2c"')
    expect(svg).toContain('Scan on your phone')

    const dataUri = tipamiQrDataUri('https://tipami.org/places/nonna-pia')
    expect(dataUri.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(dataUri)).toContain('fill="#fa5f2c"')
  })

  test('featured local tasters receive real portrait avatars on disk while unknown people fall back to initials', () => {
    for (const name of ['Maya Okafor', 'Daniel Reyes', 'Priya Natarajan', 'Sam Whitlock']) {
      const mark = personMark(name)
      expect(mark.avatar).toMatch(/^\/images\/avatars\/[a-z-]+\.webp$/)
      expect(existsSync(join(root, 'public', mark.avatar))).toBe(true)
    }

    const guest = personMark('Alex Rivera')
    expect(guest.avatar).toBe('')
    expect(guest.initials).toBe('AR')
  })

  test('all seven seeded farms resolve to distinct non-colliding photographs and local farm assets exist', () => {
    const farmSlugs = [
      'santa-monica-farmers-market',
      'cardoon-farm',
      'two-crows-orchard',
      'weiser-family-farms',
      'mcgrath-family-farm',
      'coleman-family-farms',
      'hofladen-berkelaue',
    ]

    const ids = new Set<string>()
    for (const slug of farmSlugs) {
      const result = photoFor({ slug, type: 'farm', cuisine: 'Produce' })
      expect(result.photoId.length).toBeGreaterThan(0)
      ids.add(result.photoId)
      if (result.photo.startsWith('/images/farms/'))
        expect(existsSync(join(root, 'public', result.photo))).toBe(true)
    }
    expect(ids.size).toBe(farmSlugs.length)
  })

  test('SearchHQ zig-search driver is configured as default search engine', () => {
    const src = readFileSync(join(root, 'config/search-engine.ts'), 'utf8')
    expect(src).toContain("env.SEARCH_ENGINE_DRIVER || 'zig-search'")
    expect(searchEngineConfig.zigSearch?.mode).toBe('server')
  })

  test('home view preloads the hero LCP image and allows LocationPicker dropdown overflow', () => {
    const index = readFileSync(join(root, 'resources/views/index.stx'), 'utf8')
    expect(index).toContain('lcpImageHref')
    expect(index).toContain('bento-pane-dropdown')

    const bentoCss = readFileSync(join(root, 'public/assets/styles/home-bento.css'), 'utf8')
    expect(bentoCss).toContain('.bento-pane-dropdown')
    expect(bentoCss).toContain('overflow: visible')

    const storefrontCss = readFileSync(join(root, 'public/assets/styles/storefront.css'), 'utf8')
    expect(storefrontCss).toContain(".home-category[data-type='cafe']")
    expect(storefrontCss).toContain(".home-category[data-type='bakery']")
    expect(storefrontCss).toContain(".home-category[data-type='bar']")
    expect(storefrontCss).toContain('.location-picker-search')
    expect(storefrontCss).toContain('grid-auto-flow: column')
  })

  test('performance and accessibility guards across track, orders, courier, empty states, and logo', () => {
    const tipamiSvg = readFileSync(join(root, 'public/images/logos/tipami.svg'), 'utf8')
    expect(tipamiSvg).toContain('width="48"')
    expect(tipamiSvg).toContain('height="48"')

    const track = readFileSync(join(root, 'resources/views/track.stx'), 'utf8')
    expect(track).toContain("const includeMapStyles = 'lazy'")
    expect(track).toContain("import('../lib/tracking-map')")

    const orders = readFileSync(join(root, 'resources/views/orders.stx'), 'utf8')
    expect(orders).toContain("import { loadQrDataUri } from '../lib/qr-lazy'")

    const emptyCard = readFileSync(join(root, 'resources/components/EmptyStateCard.stx'), 'utf8')
    expect(emptyCard).toContain('<h2 :text="heading()">')

    const courier = readFileSync(join(root, 'resources/components/CourierConsole.stx'), 'utf8')
    expect(courier).toContain('data-testid="courier-guest-welcome"')
    expect(courier).toContain("<h1 class=")
  })
})
