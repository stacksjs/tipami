import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

/*
 * The storefront's one stylesheet is written by hand and added to at its end
 * by every feature. A block left open where two additions meet does not fail
 * anything: the browser quietly drops each rule after it, and the pages those
 * rules belong to lose their layout with no error anywhere. That happened
 * once. This is the check that would have said so.
 */
const css = readFileSync('public/assets/styles/storefront.css', 'utf8')

describe('the storefront stylesheet', () => {
  test('closes every comment and every block it opens', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '')

    // What is left of a comment that never closed, or closed twice.
    expect(rules).not.toContain('/*')
    expect(rules).not.toContain('*/')

    let depth = 0
    let deepest = 0
    let shallowest = 0
    for (const character of rules) {
      if (character === '{')
        deepest = Math.max(deepest, ++depth)
      else if (character === '}')
        shallowest = Math.min(shallowest, --depth)
    }

    expect(depth).toBe(0)
    // A closing brace with nothing open ends the wrong block.
    expect(shallowest).toBe(0)
    // Card reveals require both scroll-animation support and motion preference.
    expect(deepest).toBeLessThanOrEqual(3)
  })

  test('still has the last rule of each feature that was appended to it', () => {
    for (const selector of ['.rate-foot', '.group-banner', '.order-photos-list', '.courier-card', '.order-change-quote'])
      expect(css).toContain(`${selector} `)
  })

  test('applies 150ms ease-in-out link and button micro-interactions with reduced-motion fallback', () => {
    const sheets = [
      ['storefront.css', css],
      ['home-bento.css', readFileSync('public/assets/styles/home-bento.css', 'utf8')],
      ['merchant.css', readFileSync('public/assets/styles/merchant.css', 'utf8')],
      ['marketplace.css', readFileSync('resources/views/dashboard/marketplace.css', 'utf8')],
      ['mobile-offline.css', readFileSync('resources/assets/styles/mobile-offline.css', 'utf8')],
    ] as const

    for (const [name, content] of sheets) {
      expect(content, `${name} should define 150ms ease-in-out transitions`).toContain('150ms ease-in-out')
      expect(content, `${name} should honor prefers-reduced-motion: reduce`).toContain('prefers-reduced-motion: reduce')
    }

    expect(css).toContain(":where(a, button, [role='button'], summary)")
    expect(css).toContain(":where(button, [role='button']):active:not(:disabled):not([aria-disabled='true'])")
  })
})
