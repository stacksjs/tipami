import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'

/*
 * Icons are decoration: the text or the control's name says what they mean.
 * An icon element a screen reader can reach is read as an empty or garbled
 * graphic, so every <i> icon is hidden from assistive technology unless it
 * is given a name of its own.
 */
describe('icons', () => {
  test('every <i> icon in a web template is hidden from assistive technology or named', () => {
    const offenders: string[] = []
    for (const file of new Glob('resources/{views,components,partials,layouts}/**/*.stx').scanSync('.')) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/<i\b((?:[^>"]|"[^"]*")*)>/g)) {
        const attributes = match[1]!
        if (!/aria-hidden|aria-label|role=/.test(attributes))
          offenders.push(`${file}:${source.slice(0, match.index).split('\n').length}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
