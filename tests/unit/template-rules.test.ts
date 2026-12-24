import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'
import { silentFailures } from '../support/silent-failures'

/*
 * Rules every web template keeps, checked across all of them rather than
 * pinned on one file at a time: a new page is held to them the moment it
 * exists, and a renamed class or moved block breaks nothing here.
 */

const webTemplates = [...new Glob('resources/{views,components,partials,layouts}/**/*.stx').scanSync('.')].sort()

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

/** The code inside each `<script>` block, comments removed, with where it starts. */
function scripts(source: string): Array<{ code: string, offset: number }> {
  return [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(match => ({
    code: match[1]!.replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' ')).replace(/\/\/.*$/gm, line => ' '.repeat(line.length)),
    offset: match.index! + match[0].indexOf(match[1]!),
  }))
}

/** An expression with every call taken out, arguments and all: what is left is what the script wrote itself. */
function withoutCalls(expression: string): string {
  let out = ''
  for (let index = 0; index < expression.length; index++) {
    if (expression[index] !== '(' || !/[\w$]$/.test(out)) {
      out += expression[index]
      continue
    }
    let depth = 1
    while (depth > 0 && ++index < expression.length)
      depth += expression[index] === '(' ? 1 : expression[index] === ')' ? -1 : 0
    out += '()'
  }
  return out
}

/** The first segment of every page of the site: `track`, `places`, `orders`, ... */
const pages = new Set([...new Glob('resources/views/**/*.stx').scanSync('.')]
  .map(file => file.replace('resources/views/', '').split(/[/.]/)[0]!)
  .filter(name => !['dashboard', 'errors', 'index', 'layouts'].includes(name)))
const PAGE_PATH = `['"\`]/(?:${[...pages].join('|')})(?![\\w-])`

/** A page address the script starts itself, rather than one put behind a prefix or handed to `localPath`. */
const STARTS_A_PATH = new RegExp(`(?:^|[?:|&(,]|\\breturn|=>)\\s*${PAGE_PATH}`)

/** The blocks that run in the browser. */
function clientScripts(source: string) {
  return scripts(source).filter(({ offset }) => !/<script\b[^>]*\bserver\b[^>]*>$/.test(source.slice(0, offset)))
}

describe('web templates', () => {
  test('a link a script builds keeps the reader in their language', () => {
    // The server rewrites the addresses in the markup, never one built in the
    // browser: `localPath` (functions/local-path) puts the language on those.
    const offenders: string[] = []
    for (const file of webTemplates) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/\s:(?:href|to)="([^"]*)"/g)) {
        if (STARTS_A_PATH.test(withoutCalls(match[1]!)))
          offenders.push(`${file}:${lineOf(source, match.index!)}`)
      }
      for (const { code, offset } of scripts(source)) {
        for (const match of code.matchAll(new RegExp(`(?<![\\w.])navigate\\(\\s*${PAGE_PATH}`, 'g')))
          offenders.push(`${file}:${lineOf(source, offset + match.index!)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('an action that fails says so', () => {
    // A `finally` with no `catch` around a request, or a write under an empty
    // `catch`: the button works for a moment and then nothing happened, and
    // nobody is told. Catch it and say it (functions/failure).
    const heardElsewhere = new Set([
      // Remembers the picked area for next time; the caller goes to that area's page either way.
      'resources/functions/location-picker.ts selectVisitorLocation',
    ])
    const offenders: string[] = []
    const files = [...webTemplates, ...[...new Glob('resources/{functions,lib}/**/*.ts').scanSync('.')].sort()]
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      const blocks = file.endsWith('.stx') ? scripts(source) : [{ code: source, offset: 0 }]
      for (const { code, offset } of blocks) {
        for (const failure of silentFailures(code)) {
          if (!heardElsewhere.delete(`${file} ${failure.name}`))
            offenders.push(`${file}:${lineOf(source, offset + failure.offset)} ${failure.name}`)
        }
      }
    }
    expect(offenders).toEqual([])
    // An exception nobody needs any more goes.
    expect([...heardElsewhere]).toEqual([])
  })

  test('the check for silent failures knows a handled one from an unhandled one', () => {
    const kinds = (code: string) => silentFailures(code).map(failure => `${failure.name} ${failure.kind}`)
    expect(kinds('async function a() { try { await send(url) } finally { busy.set(false) } }')).toEqual(['a uncaught'])
    expect(kinds('async function a() { try { await apiGet(url) } catch { failed.set(true) } finally { busy.set(false) } }')).toEqual([])
    expect(kinds('async function b() { try { await send(url) } catch {} }')).toEqual(['b swallowed'])
    expect(kinds('async function c() { try { await apiGet(url) } catch {} }')).toEqual([])
    expect(kinds('const d = async () => { try { await send(url, { a: f(1) }).catch(() => null) } finally { done() } }')).toEqual([])
    expect(kinds('async function e() { try { try { await send(url) } catch { say() } } finally { done() } }')).toEqual([])
    expect(kinds('async function f() { try { say("} send(x)") } finally { done() } }')).toEqual([])
  })

  test('a place without a cuisine is called by the name of its kind, not by its column', () => {
    // `home_kitchen` is what the database calls it.
    const offenders: string[] = []
    for (const file of webTemplates) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/\bcuisine\s*(?:\|\||\?\?)\s*[\w.]+\.type\b|\{\{\s*(?:place|business|farm|item|card)\.type\s*\}\}/g))
        offenders.push(`${file}:${lineOf(source, match.index!)}`)
    }
    expect(offenders).toEqual([])
  })

  test('a function that hands out a page address hands out a localized one', () => {
    // These never reach a link: a route pattern, a storage key, a path the
    // phone app opens by itself.
    const neverALink = /^resources\/(?:functions|lib)\/(?:native-|order-links|cart\/)/
    const offenders: string[] = []
    const sources = [...webTemplates, ...new Glob('resources/{functions,lib}/**/*.ts').scanSync('.')].filter(file => !neverALink.test(file) && !file.includes('/Native'))
    for (const file of sources) {
      const source = readFileSync(file, 'utf8')
      const blocks = file.endsWith('.stx') ? clientScripts(source) : [{ code: source, offset: 0 }]
      for (const { code, offset } of blocks) {
        for (const match of code.matchAll(new RegExp(`(?:\\breturn|=>)\\s*(?:[^\\n(]*\\?\\s*)?${PAGE_PATH}`, 'g')))
          offenders.push(`${file}:${lineOf(source, offset + match.index!)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('scripts reach the page through signals and composables, never window or document', () => {
    const offenders: string[] = []
    for (const file of webTemplates) {
      const source = readFileSync(file, 'utf8')
      for (const { code, offset } of scripts(source)) {
        for (const match of code.matchAll(/(?<![\w.$'"`])(?:window|document)\.[A-Za-z_]/g))
          offenders.push(`${file}:${lineOf(source, offset + match.index!)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('anything clickable is a control a keyboard can reach', () => {
    // A <div> or <span> with a click handler is skipped by Tab and announced as
    // plain text. Use a <button> or <a>, or give it a role it can be reached as.
    const offenders: string[] = []
    for (const file of webTemplates) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/<(?:div|span|li|article|section|img)\b((?:[^>"]|"[^"]*")*)>/g)) {
        const attributes = match[1]!
        if (/(?:^|\s)@click\b/.test(attributes) && !/\brole=|\bdata-native=/.test(attributes))
          offenders.push(`${file}:${lineOf(source, match.index!)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('every <i> icon is hidden from assistive technology or named', () => {
    // Icons are decoration: the text or the control's name says what they
    // mean. An icon a screen reader can reach is read as an empty or garbled
    // graphic, so it is hidden unless it is given a name of its own.
    const offenders: string[] = []
    for (const file of webTemplates) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/<i\b((?:[^>"]|"[^"]*")*)>/g)) {
        if (!/aria-hidden|aria-label|role=/.test(match[1]!))
          offenders.push(`${file}:${lineOf(source, match.index!)}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('locales', () => {
  test('no message uses an em-dash or a separator en-dash', () => {
    const offenders: string[] = []
    for (const file of [...new Glob('locales/*.yml').scanSync('.')].sort()) {
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        if (/[\u2014\u2013]/.test(line))
          offenders.push(`${file}:${index + 1}`)
      })
    }
    expect(offenders).toEqual([])
  })
})

describe('the repository', () => {
  test('runtime caches stay out of git', () => {
    const ignored = readFileSync('.gitignore', 'utf8').split('\n').map(line => line.trim())
    // Map tiles are fetched and cached at runtime, per server.
    expect(ignored).toContain('storage/tiles/')
  })
})
