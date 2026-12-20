import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'
import { scrollBehavior } from '../../resources/lib/reduced-motion'

const original = globalThis.matchMedia

afterEach(() => {
  globalThis.matchMedia = original
})

function reduce(on: boolean) {
  globalThis.matchMedia = ((query: string) => ({ matches: on && query.includes('reduce') })) as unknown as typeof matchMedia
}

describe('scrollBehavior', () => {
  test('scrolls smoothly unless the reader asked for less motion', () => {
    reduce(false)
    expect(scrollBehavior()).toBe('smooth')
    reduce(true)
    expect(scrollBehavior()).toBe('auto')
  })

  test('no script hard-codes a smooth scroll', () => {
    const offenders: string[] = []
    for (const file of new Glob('resources/**/*.{ts,stx}').scanSync('.')) {
      if (/behavior:\s*['"]smooth['"]/.test(readFileSync(file, 'utf8')))
        offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})
