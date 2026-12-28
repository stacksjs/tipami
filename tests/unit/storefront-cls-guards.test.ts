import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const chrome = readFileSync('resources/partials/chrome.stx', 'utf8')
const discover = readFileSync('resources/views/discover.stx', 'utf8')
const quickFilters = readFileSync('resources/components/DiscoverQuickFilters.stx', 'utf8')
const placeSurplus = readFileSync('resources/components/PlaceSurplusWidget.stx', 'utf8')
const placeView = readFileSync('resources/views/places/[slug].stx', 'utf8')
const placeBody = readFileSync('resources/partials/place-body.stx', 'utf8')
const placeCheckin = readFileSync('resources/components/PlaceCheckinButton.stx', 'utf8')
const readAloud = readFileSync('resources/components/ReadAloudButton.stx', 'utf8')
const mapHelper = readFileSync('resources/functions/map.ts', 'utf8')
const headPartial = readFileSync('resources/partials/head.stx', 'utf8')
const homeBentoCss = readFileSync('public/assets/styles/home-bento.css', 'utf8')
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

  test('Home bento desktop header is fixed from first paint when scripting is enabled', () => {
    expect(homeBentoCss).toContain('@media (min-width: 1024px) and (scripting: enabled)')
    expect(homeBentoCss).not.toContain("html[data-home-nav='ready'] body[data-home-bento='true'] .storefront-header")
  })

  test('Place surplus widget preloads active bags on SSR to prevent shifting the loyalty card', () => {
    expect(placeSurplus).toContain('activeSurplusBags({ businessSlug: slug })')
    expect(placeSurplus).toContain('@foreach (initialBagCards as ssrBag)')
    expect(placeSurplus).toContain('data-empty="{{ hasInitialBags ? \'false\' : \'true\' }}"')
    expect(placeSurplus).not.toContain('<section :if="bags().length > 0" x-cloak')
    expect(storefrontCss).toContain(".rescue-widget[data-empty='true']")
  })

  test('Place hero action pills and reservation banner render on SSR without x-cloak shifts', () => {
    expect(placeBody).toContain("<span :text=\"saved() ? say('business.saved', 'Saved') : say('business.save', 'Save')\">{{ t('business.save') }}</span>")
    expect(placeBody).toContain('<div :hidden="placeMode() === \'dineout\'" class="place-reserve-banner mt-5">')
    expect(placeBody).not.toContain('<div :if="placeMode() !== \'dineout\'" x-cloak class="mt-5">')
    expect(placeCheckin).toContain('placeCheckinsFor(slug, 12)')
    expect(placeCheckin).toContain('<span :text="checkedIn() ? checkedInText : checkInText">{{ strCheckIn }}</span>')
    expect(readAloud).toContain('<span :text="speaking() ? stopLabel : readLabel">{{ labelRead }}</span>')
    expect(storefrontCss).toContain('.place-reserve-banner[hidden]')
    expect(storefrontCss).toContain(".place-checkin-count[data-empty='true']")
  })

  test('Discover and Place link fingerprinted map CSS as non-blocking print media until map mount', () => {
    expect(discover).toContain("const includeMapStyles = 'lazy'")
    expect(placeView).toContain("const includeMapStyles = found ? 'lazy' : false")
    expect(headPartial).toContain('<link rel="stylesheet" href="/assets/styles/ts-maps.css" media="print" data-map-stylesheet>')
    expect(mapHelper).toContain('export function ensureMapStyles()')
    expect(mapHelper).toContain('link[data-map-stylesheet]')
    expect(mapHelper).toContain("deferred.media = 'all'")
  })

  test('Discover and Place preload LCP images, keep headings/targets accessible, and defer QR bundle', () => {
    expect(headPartial).toContain('<link rel="preload" as="image" href="{{ headLcpImageHref }}"')
    expect(discover).toContain('const lcpImageNoFingerprint = true')
    expect(discover).toContain(':loading="card.eager ? \'eager\' : \'lazy\'"')
    expect(discover).toContain(':fetchpriority="card.eager ? \'high\' : \'auto\'"')
    expect(discover).toContain('<h2 class="discover-results-heading" :aria-busy="loading() ? \'true\' : \'false\'"><span role="status">')
    expect(discover).toContain('min-h-6')
    expect(placeView).toContain('const lcpImageHref = found ? vm.photo : \'\'')
    expect(placeView).not.toContain("from '../../functions/qr'")
    expect(placeSurplus).not.toContain("from '../functions/qr'")
    expect(placeBody).toContain("@if (vm.type === 'farm')")
    expect(readAloud).toContain('@if (compact)aria-label="{{ labelAria }}"@endif')
  })
})
