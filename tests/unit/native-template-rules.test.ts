import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Glob } from 'bun'

/*
 * Rules every native screen keeps, and every part a native screen is built
 * from. They are read off the template because the host, not the screen,
 * decides what a nested press or an unnamed control does.
 */

const nativeTemplates = [...new Glob('resources/{native,components}/**/*.stx').scanSync('.')]
  .filter(file => file.startsWith('resources/native/') || /\/Native[^/]*\.stx$/.test(file))
  .sort()

interface Tag { name: string, attributes: string, closing: boolean, empty: boolean, at: string }

function tagsIn(file: string): Tag[] {
  const blank = (block: string) => block.replace(/[^\n]/g, ' ')
  const template = readFileSync(file, 'utf8').replace(/<script\b[\s\S]*?<\/script>/g, blank).replace(/<!--[\s\S]*?-->/g, blank)
  return [...template.matchAll(/<(\/?)([A-Z]\w*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)].map(match => ({
    name: match[2]!,
    attributes: match[3]!,
    closing: match[1] === '/',
    empty: match[3]!.trimEnd().endsWith('/'),
    at: `${file}:${template.slice(0, match.index).split('\n').length}`,
  }))
}

const isControl = (tag: Tag) => tag.name === 'Pressable' || tag.name === 'Button'

test('the rules read every native screen', () => {
  expect(nativeTemplates).toContain('resources/native/Home.stx')
  expect(nativeTemplates.flatMap(tagsIn).filter(isControl).length).toBeGreaterThan(200)
})

test('no control sits inside another: a press reaches every Pressable around it', () => {
  const offenders: string[] = []
  for (const file of nativeTemplates) {
    let open = 0
    for (const tag of tagsIn(file).filter(isControl)) {
      if (tag.closing) {
        open--
        continue
      }
      if (open > 0)
        offenders.push(tag.at)
      if (!tag.empty)
        open++
    }
  }
  expect(offenders).toEqual([])
})

test('a control that looks chosen says so to a screen reader', () => {
  const offenders = nativeTemplates.flatMap(tagsIn).filter(tag => tag.name === 'Pressable' && !tag.closing
    && /:class="[^"]*\?[^"]*\bui\.\w*(?:Active|Accent)\b/.test(tag.attributes)
    && !/:accessibilityState="\{[^"]*\b(?:selected|checked|expanded):/.test(tag.attributes))
  expect(offenders.map(tag => tag.at)).toEqual([])
})

test('every text field has a name of its own, not only a placeholder that typing removes', () => {
  const offenders = nativeTemplates.flatMap(tagsIn)
    .filter(tag => tag.name === 'TextInput' && !tag.closing && !/:?accessibilityLabel="[^"]+"/.test(tag.attributes))
  expect(offenders.map(tag => tag.at)).toEqual([])
})
