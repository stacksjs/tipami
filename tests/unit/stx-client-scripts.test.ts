import { describe, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import ui from '../../config/ui'

/**
 * stx refuses to render a page whose client script reaches for a DOM API it
 * wraps, or a raw timer: the whole page answers 500, wherever in it the
 * component sits. Nothing before the first request says so, which is late.
 */

const ROOT = join(import.meta.dir, '../..')
const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
/** The scripts stx leaves alone: the server's, and ones that are data or live elsewhere. */
const UNCHECKED = /\bserver\b|\bsrc\s*=|\btype\s*=\s*["'](?!(?:text\/javascript|application\/javascript|module)["'])[^"']*["']/i

describe('client scripts', () => {
  test('every page and component passes the rules stx renders under', async () => {
    expect(ui.strict).toBe(true)
    // Not exported by the package; loaded from beside its entry so the rules are the installed ones.
    const entry = Bun.resolveSync('@stacksjs/stx', ROOT)
    const { validateClientScript } = await import(join(dirname(entry), 'script-validation.js'))
    expect(() => validateClientScript('setInterval(() => {}, 1)', 'probe.stx', true)).toThrow('setInterval')

    const broken: string[] = []
    let scripts = 0
    for (const file of new Bun.Glob('resources/{views,components,partials,layouts,native}/**/*.stx').scanSync({ cwd: ROOT })) {
      for (const [, attributes, content] of (await Bun.file(join(ROOT, file)).text()).matchAll(SCRIPT)) {
        if (UNCHECKED.test(attributes!))
          continue
        scripts++
        try {
          validateClientScript(content!, file, true)
        }
        catch (error) {
          broken.push(String((error as Error).message))
        }
      }
    }
    expect(scripts).toBeGreaterThan(100)
    expect(broken).toEqual([])
  })

  test('no web expression mixes a signal with the server\'s t(), which renders as nothing', async () => {
    const mixed: string[] = []
    let expressions = 0
    for (const file of new Bun.Glob('resources/{views,components,partials,layouts}/**/*.stx').scanSync({ cwd: ROOT })) {
      const source = await Bun.file(join(ROOT, file)).text()
      const client = [...source.matchAll(SCRIPT)].filter(([, attributes]) => !UNCHECKED.test(attributes!)).map(match => match[2]).join('\n')
      // A native component is handed its translator and defines a `t` of its own.
      if (/function t\(|const t\b/.test(client))
        continue
      const markup = source.replace(SCRIPT, '').replace(/\{\{--[\s\S]*?--\}\}/g, '')
      for (const [, expression] of markup.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
        expressions++
        const withoutText = expression!.replace(/'[^']*'/g, '')
        if (/(?<![\w.])t\(/.test(withoutText) && /\b(?!t\()[a-z]\w*\(\)/i.test(withoutText))
          mixed.push(`${file}: ${expression!.trim()}`)
      }
    }
    expect(expressions).toBeGreaterThan(1000)
    expect(mixed).toEqual([])
  })
})
