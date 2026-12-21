import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'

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

describe('web templates', () => {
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
