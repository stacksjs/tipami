import { expect, test } from 'bun:test'
import { Glob } from 'bun'
import { resolve } from 'node:path'

/** A `<button>` without a type submits the form around it, whatever its click handler does. */
test('every button inside a form says what it does', async () => {
  const root = resolve(import.meta.dir, '../..')
  const untyped: string[] = []
  let forms = 0
  for (const file of new Glob('resources/**/*.stx').scanSync(root)) {
    const source = (await Bun.file(resolve(root, file)).text()).replace(/\{\{--[\s\S]*?--\}\}|<!--[\s\S]*?-->/g, '')
    for (const [form] of source.matchAll(/<form\b[\s\S]*?<\/form>/g)) {
      forms += 1
      for (const [tag] of form.matchAll(/<button\b(?:"[^"]*"|'[^']*'|[^>"'])*>/g)) {
        if (!/\s:?type=/.test(tag))
          untyped.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`)
      }
    }
  }
  expect(forms).toBeGreaterThan(10)
  expect(untyped).toEqual([])
})
