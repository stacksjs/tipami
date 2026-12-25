import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const chrome = readFileSync('resources/partials/chrome.stx', 'utf8')
const discover = readFileSync('resources/views/discover.stx', 'utf8')
const quickFilters = readFileSync('resources/components/DiscoverQuickFilters.stx', 'utf8')
const storefrontCss = readFileSync('public/assets/styles/storefront.css', 'utf8')

describe('storefront CLS prevention guards', () => {
  test('demo notice renders on first paint with :hidden rather than cloaked :show', () => {
    expect(chrome).toContain('<aside :hidden="demoDismissed()"')
    expect(chrome).not.toContain('<aside :show="!demoDismissed()"')
    expect(storefrontCss).toContain('[data-demo-notice][hidden]')
  })

  test('Discover toolbar and quick filter bar render on first paint with reserved heights', () => {
    expect(discover).toContain('<div :hidden="fulfilment() === \'dinein\' && !query().trim() && !mapView()" class="discover-toolbar">')
    expect(discover).toContain('<div :hidden="fulfilment() === \'dinein\' && !query().trim() && !mapView()" class="relative discover-popover-anchor">')
    expect(discover).toContain('<span :text="String(total())">{{ initialTotal }}</span>')
    expect(storefrontCss).toContain('.discover-toolbar[hidden]')
    expect(storefrontCss).toContain('.discover-popover-anchor[hidden]')
    expect(storefrontCss).toMatch(/\.discover-toolbar\s*\{[^}]*min-height:\s*3\.75rem/)
    expect(storefrontCss).toMatch(/\.discover-popover-anchor\s*\{[^}]*min-height:\s*3\.25rem/)
  })

  test('Discover quick-filter popover triggers bind :text with localized SSR labels', () => {
    expect(quickFilters).toContain(':text="minRating() > 0 ?')
    expect(quickFilters).toContain(':text="maxPrice() < 4 ?')
    expect(quickFilters).toContain(':text="maxDeliveryFee() > 0 ?')
    expect(quickFilters).toContain(':text="selectedDietary().length > 0 ?')
    expect(quickFilters).toContain("{{ t('filters_ux.delivery_fee') }}")
  })

  test('Geist declares a metric-matched fallback font face to minimize web-font swap CLS', () => {
    expect(storefrontCss).toContain("font-family: 'Geist Fallback'")
    expect(storefrontCss).toContain('ascent-override:')
    expect(storefrontCss).toContain('descent-override:')
    expect(storefrontCss).toContain("--font-sans: 'Geist', 'Geist Fallback'")
  })
})
