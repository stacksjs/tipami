import { CSSGenerator, defaultConfig } from '@stacksjs/ts-css/engine'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'
import cssConfig from '../../config/css'

/*
 * Tangerine words have to be readable: 4.5:1 on every ground they are written
 * on, in both themes. The ratios are worked out from the tokens the storefront
 * ships and the utility the templates wear, so a change to either is measured.
 */

const css = readFileSync('public/assets/styles/storefront.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

/** The custom properties set by every rule with exactly this selector, later ones winning. */
function tokens(selector: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (block[1]!.trim() !== selector)
      continue
    for (const declaration of block[2]!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
      found[declaration[1]!] = declaration[2]!.trim()
  }
  return found
}

/** `:root` as it reads outside a media query; the dark scheme's own `:root` only restates --action. */
const root = tokens(':root')
const darkAction = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/.exec(css)![1]!
const lightAction = /:root \{([^}]*--action:[^}]*)\}/.exec(css)![1]!
const action = (block: string) => /--action:\s*([^;]+);/.exec(block)![1]!.trim()

const themes = {
  'light': { ...root, '--action': action(lightAction) },
  'dark, chosen': { ...root, '--action': action(darkAction), ...tokens(':root[data-theme=\'dark\']') },
  'dark, by the system': { ...root, '--action': action(darkAction), ...tokens(':root:not([data-theme=\'light\'])') },
} as Record<string, Record<string, string>>

type Color = [red: number, green: number, blue: number, alpha: number]

function parse(value: string): Color {
  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value)
  if (hex)
    return [Number.parseInt(hex[1]!, 16), Number.parseInt(hex[2]!, 16), Number.parseInt(hex[3]!, 16), 1]
  const rgba = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+))?\s*\)$/.exec(value)
  if (!rgba)
    throw new Error(`Not a colour this test can read: ${value}`)
  return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4] ?? 1)]
}

function over(top: Color, under: Color): Color {
  return [0, 1, 2].map(index => top[index]! * top[3] + under[index]! * (1 - top[3])).concat(1) as Color
}

function luminance(color: Color): number {
  const [red, green, blue] = color.slice(0, 3).map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
}

function contrast(text: Color, ground: Color): number {
  const [one, two] = [luminance(over(text, ground)), luminance(ground)]
  return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05)
}

/** The rules the engine writes for one of the app's utilities. */
function rulesFor(utility: string): string {
  const generator = new CSSGenerator({ ...defaultConfig, shortcuts: cssConfig.shortcuts, preflights: [] } as never)
  generator.generate(utility)
  return generator.toCSS(false)
}

/** The token a utility paints words with, or an icon that wears it. */
function colorToken(utility: string, icon = false): string {
  const selector = icon ? `\\.${utility}:is\\(i\\)` : `\\.${utility}`
  const rule = new RegExp(`${selector}\\s*\\{[^}]*color:\\s*var\\((--[\\w-]+)\\)`).exec(rulesFor(utility))
  if (!rule)
    throw new Error(`${utility} sets no colour`)
  return rule[1]!
}

describe('tangerine text', () => {
  for (const [theme, values] of Object.entries(themes)) {
    for (const utility of ['web-text-accent', 'web-text-action']) {
      test(`${utility} reads at 4.5:1 on every ground (${theme})`, () => {
        const text = parse(values[colorToken(utility)]!)
        const tooFaint: string[] = []
        for (const paper of ['--paper', '--paper-raised', '--paper-sunken']) {
          const ground = parse(values[paper]!)
          const grounds = { [paper]: ground, [`--accent-soft on ${paper}`]: over(parse(values['--accent-soft']!), ground) }
          for (const [name, color] of Object.entries(grounds)) {
            const ratio = contrast(text, color)
            if (ratio < 4.5)
              tooFaint.push(`${name}: ${ratio.toFixed(2)}`)
          }
        }
        expect(tooFaint).toEqual([])
      })
    }
  }

  test('an icon and a fill keep the brand accent', () => {
    expect(colorToken('web-text-accent', true)).toBe('--accent')
    expect(colorToken('web-icon-accent')).toBe('--accent')
    expect(rulesFor('web-bg-accent')).toContain('var(--accent)')
    expect(root['--accent']).toBe('#fa5f2c')
  })

  test('the stylesheet writes words in --accent-text, and only icons in --accent', () => {
    // Tiles and rounds that hold one icon and nothing to read.
    const iconHolders = ['.icon-tile', '.home-category-icon', '.courier-card-face']
    const offenders: string[] = []
    for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/(?:^|[;\s])color:\s*var\(--accent\)/.test(block[2]!))
        continue
      for (const selector of block[1]!.split(',').map(part => part.trim())) {
        if (!/(?:^|[\s>])i$/.test(selector) && !iconHolders.includes(selector))
          offenders.push(selector)
      }
    }
    expect(offenders).toEqual([])
  })

  test('no template reaches past the utility for the brand accent', () => {
    const offenders = [...new Glob('resources/{views,components,partials,layouts}/**/*.stx').scanSync('.')]
      .filter(file => /\[color:var\(--accent\)\]|(?<![\w-])color:\s*var\(--accent\)/.test(readFileSync(file, 'utf8')))
    expect(offenders).toEqual([])
  })
})
