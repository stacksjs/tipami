import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const homeView = readFileSync('resources/views/index.stx', 'utf8')
const heroComponent = readFileSync('resources/components/HomeHero.stx', 'utf8')
const headPartial = readFileSync('resources/partials/head.stx', 'utf8')
const bentoCss = readFileSync('public/assets/styles/home-bento.css', 'utf8')
const navObserver = readFileSync('resources/lib/home-bento-nav.ts', 'utf8')

describe('Rex-inspired Tipami marketing landing page', () => {
  test('home view enables the 6px cinema bento layout and loads home-bento.css', () => {
    expect(homeView).toContain('const includeHomeBentoStyles = true')
    expect(homeView).toContain('<body data-home-bento="true">')
    expect(homeView).toContain('class="home-bento"')
    expect(homeView).toContain('observeHomeBentoNav')
    expect(headPartial).toContain('/assets/styles/home-bento.css')
    expect(bentoCss).toContain('--bento-gap: 6px;')
    expect(bentoCss).toContain('--bento-radius: 14px;')
  })

  test('3-column full-viewport hero keeps zero-JS Play/Pause first in DOM and preserves search form', () => {
    const sectionIndex = heroComponent.indexOf('<section class="home-hero"')
    const checkboxIndex = heroComponent.indexOf('id="hero-pause"')
    const pitchIndex = heroComponent.indexOf('class="home-hero-pitch"')
    const desktopIndex = heroComponent.indexOf('class="home-hero-desktop"')
    const phoneIndex = heroComponent.indexOf('class="home-hero-phone"')

    expect(sectionIndex).toBeGreaterThan(-1)
    expect(checkboxIndex).toBeGreaterThan(sectionIndex)
    expect(pitchIndex).toBeGreaterThan(checkboxIndex)
    expect(desktopIndex).toBeGreaterThan(pitchIndex)
    expect(phoneIndex).toBeGreaterThan(desktopIndex)

    // Zero client scripts in HomeHero itself.
    expect(heroComponent).not.toContain('<script client')
    // Preserves the live search and region controls.
    expect(heroComponent).toContain('role="search"')
    expect(heroComponent).toContain('name="q"')
    expect(heroComponent).toContain('name="region"')
    // Precomputed placeHref instead of reading `place?.slug` directly in template markup.
    expect(heroComponent).not.toContain('place?.slug')
    expect(heroComponent).toContain('href="{{ placeHref }}"')
    // Uses Iconify hugeicons only, never inline SVGs.
    expect(heroComponent).not.toContain('<svg')
    expect(heroComponent).toContain('i-hugeicons-pause')
    expect(heroComponent).toContain('i-hugeicons-play')
  })

  test('bento CSS defines light + dark parity, scroll-triggered frosted nav, and reduced-motion static frame', () => {
    expect(bentoCss).toContain(":root[data-theme='dark']")
    expect(bentoCss).toContain('@media (prefers-color-scheme: dark)')
    expect(bentoCss).toContain('@media (min-width: 1024px) and (scripting: enabled)')
    expect(bentoCss).toContain("body[data-home-bento='true'] .storefront-header")
    expect(bentoCss).toContain('.storefront-header:focus-within')
    expect(bentoCss).toContain('backdrop-filter: blur(20px) saturate(1.4)')
    expect(bentoCss).toContain('.hero-pause-input:checked ~ .home-hero-desktop .hero-anim')
    expect(bentoCss).toContain('.hero-pause-input:checked ~ .home-hero-phone .hero-anim')
    expect(bentoCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(bentoCss).toContain('clip-path: none !important')
    expect(bentoCss).toContain('opacity: 1 !important')
  })

  test('scroll-triggered nav observer guards IntersectionObserver and cleans up attributes on unmount', () => {
    expect(navObserver).toContain('IntersectionObserver')
    expect(navObserver).toContain("setAttribute('data-home-nav', 'ready')")
    expect(navObserver).toContain("removeAttribute('data-home-nav')")
    expect(navObserver).toContain("removeAttribute('data-home-nav-shown')")
    expect(navObserver).toContain("removeAttribute('data-home-bento')")
  })

  test('inline bright-to-muted lead-in typography is used across home bands with zero em-dashes', () => {
    expect(homeView).toContain('class="inline-lead-group')
    expect(homeView).toContain('class="inline-lead-muted"')
    for (const [name, content] of [
      ['index.stx', homeView],
      ['HomeHero.stx', heroComponent],
      ['home-bento.css', bentoCss],
      ['home-bento-nav.ts', navObserver],
    ] as const) {
      expect({ name, hasDash: /[\u2014\u2013]/.test(content) }).toEqual({ name, hasDash: false })
    }
  })

  test('hero showcase mirrors Tipami desktop and iOS app UIs in both light and dark modes', () => {
    expect(heroComponent).toContain('data-testid="hero-app-showcase"')
    expect(heroComponent).toContain('class="hero-win-tabs"')
    expect(heroComponent).toContain('class="hero-app-card hero-featured-place"')
    expect(heroComponent).toContain('class="hero-order-sheet"')
    expect(heroComponent).toContain('class="hero-win-cta"')
    expect(heroComponent).toContain('class="hero-phone-place"')
    expect(heroComponent).toContain('class="hero-phone-homebar"')
    expect(bentoCss).toContain('--bento-stage-surface: #faf8f5;')
    expect(bentoCss).toContain('--bento-stage-surface: #141417;')
    expect(bentoCss).toContain('--bento-stage-map-bg:')
    expect(homeView).toContain(':heroPlaces="heroShowcasePlaces"')
  })

  test('preserves all key storefront home landmarks and anchors', () => {
    for (const marker of [
      'id="main-content"',
      'data-stx-content',
      'home-live-order-banner',
      'id="dine-out-showcase"',
      'id="home-categories"',
      'id="home-tonight"',
      'id="home-activity"',
      'id="home-closing-heading"',
      'data-testid="home-mobile-quick-dock"',
      'data-testid="home-pass-toast"',
    ]) {
      expect(homeView).toContain(marker)
    }
  })
})
