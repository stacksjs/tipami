import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

/**
 * A page's script can only say what its page sent it.
 *
 * `say('orders.title', 'Your orders')` reads a dictionary the server rendered
 * into the page (`data-i18n-strings`) and falls back to the English beside it.
 * So a key nobody sent is not an error anywhere: the German page just has one
 * English sentence in it. This follows each page to every component, partial
 * and module it loads, and compares what they say with what they send.
 */

const ROOT = process.cwd()
const RESOURCES = join(ROOT, 'resources')
type Messages = { [key: string]: string | Messages }

const english = Bun.YAML.parse(readFileSync(join(ROOT, 'locales/en.yml'), 'utf8')) as Messages
const known = new Set<string>()
;(function walk(messages: Messages, prefix: string) {
  for (const [key, value] of Object.entries(messages)) {
    if (value && typeof value === 'object')
      walk(value, `${prefix}${key}.`)
    else
      known.add(`${prefix}${key}`)
  }
})(english, '')

interface Source { loads: string[], says: string[], saysPrefix: string[], sends: string[], sendsPrefix: string[] }

const sources = new Map<string, Source>()

function resolveModule(from: string, target: string): string | null {
  const base = join(dirname(from), target)
  return [base, `${base}.ts`, `${base}.stx`, join(base, 'index.ts')].find(file => /\.(?:ts|stx)$/.test(file) && existsSync(file)) ?? null
}

function read(file: string): Source {
  const saved = sources.get(file)
  if (saved)
    return saved

  const text = readFileSync(file, 'utf8').replace(/\{\{--[\s\S]*?--\}\}/g, '').replace(/^\s*(?:\/\/|\*).*$/gm, '')
  const all = (pattern: RegExp) => [...text.matchAll(pattern)].map(match => match[1]!)
  const isTemplate = file.endsWith('.stx')
  const loads = all(/(?<!import type [^\n]*)(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g).map(target => resolveModule(file, target))
  if (isTemplate) {
    loads.push(
      ...all(/@include\(\s*['"]([^'"]+)['"]/g).map(name => join(RESOURCES, 'partials', `${name}.stx`)),
      ...all(/<([A-Z][A-Za-z]+)[\s/>]/g).map(name => join(RESOURCES, 'components', `${name}.stx`)),
    )
  }
  const source = {
    loads: loads.filter((target): target is string => target !== null && existsSync(target)),
    says: all(/\bsay\(\s*['"]([\w.]+\w)['"]\s*[,)]/g),
    saysPrefix: [...all(/\bsay\(\s*`([\w.]+)\$\{/g), ...all(/\bsay\(\s*['"]([\w.]+)['"]\s*\+/g)],
    // Keys written on the server side of a template, or in the shared lists.
    sends: isTemplate || file.includes('/Actions/Locale/')
      ? all(/['"]([\w-]+\.[\w.-]+)['"]/g).filter(key => known.has(key))
      : [],
    // A list built from data: `[`rating.tag_${tag}`, t(...)]`.
    sendsPrefix: isTemplate ? all(/[[ ]`([\w.]+)\$\{[^`]*`,\s*(?:t\(|copy\])/g) : [],
  }
  sources.set(file, source)
  return source
}

function everythingIn(page: string): string[] {
  const seen = new Set<string>()
  const queue = [page]
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file))
      continue
    seen.add(file)
    // The server's own modules say nothing in a browser; their lists of strings do count.
    if (!file.startsWith(RESOURCES) && !file.includes('/Actions/Locale/'))
      continue
    queue.push(...read(file).loads)
  }
  return [...seen].filter(file => file.startsWith(RESOURCES) || file.includes('/Actions/Locale/'))
}

/** Sent by a shared function that reads its keys from data: `foodPreferenceMessages`. */
const BUILT_ELSEWHERE = ['food_choices.']

const pages = [...new Bun.Glob('views/**/*.stx').scanSync({ cwd: RESOURCES })]
  // The admin console is one language, and stx's own shell.
  .filter(page => !page.startsWith('views/dashboard/'))
  .map(page => join(RESOURCES, page))

test('every string a page\'s script says is one its page sends', () => {
  const missing = new Set<string>()
  for (const page of pages) {
    const files = everythingIn(page).map(read)
    const sent = new Set(files.flatMap((source, index) => {
      // A script's own `say('x')` is a quoted key too, and is not sending it.
      const spoken = new Map<string, number>()
      for (const key of source.says)
        spoken.set(key, (spoken.get(key) ?? 0) + 1)
      return files[index]!.sends.filter((key) => {
        const left = spoken.get(key) ?? 0
        if (left > 0)
          spoken.set(key, left - 1)
        return left === 0
      })
    }))
    for (const source of files) {
      for (const key of source.says) {
        if (!sent.has(key))
          missing.add(`${relative(RESOURCES, page)}: ${key}`)
      }
      for (const prefix of source.saysPrefix) {
        const built = files.some(other => other.sendsPrefix.includes(prefix)) || BUILT_ELSEWHERE.some(start => prefix.startsWith(start))
        if (!built && ![...sent].some(key => key.startsWith(prefix)))
          missing.add(`${relative(RESOURCES, page)}: ${prefix}*`)
      }
    }
  }
  expect([...missing].sort()).toEqual([])
})
