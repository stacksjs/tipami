import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render } from '@stacksjs/stx/testing'
import { refreshDatabase } from '../support/database'

/** The home and Discover pages, as the server sends them, with the Co-op Pass on sale and without. */

refreshDatabase()
const root = join(import.meta.dir, '../..')
const before = process.env.TIPAMI_ALLOW_DEMO_PASS

afterEach(() => {
  if (before === undefined)
    delete process.env.TIPAMI_ALLOW_DEMO_PASS
  else
    process.env.TIPAMI_ALLOW_DEMO_PASS = before
})

async function html(view: string): Promise<string> {
  const filePath = join(root, 'resources/views', view)
  return await render(readFileSync(filePath, 'utf8'), {
    filePath,
    stxOptions: { root, componentsDir: join(root, 'resources/components'), partialsDir: join(root, 'resources/partials'), layoutsDir: join(root, 'resources/layouts'), buildMode: 'serve', cache: false },
  } as never)
}

test('the pass is advertised only where it can be bought, for what it does', async () => {
  delete process.env.TIPAMI_ALLOW_DEMO_PASS
  for (const view of ['index.stx', 'discover.stx']) {
    const page = await html(view)
    expect(page.length).toBeGreaterThan(20_000)
    expect(page).not.toContain('account?tab=pass"')
    expect(page).not.toContain('data-testid="membership-pass-ticket"')
  }

  process.env.TIPAMI_ALLOW_DEMO_PASS = 'true'
  const home = await html('index.stx')
  expect(home).toContain('Co-op Pass: no base delivery fee on orders from $15')
  expect(home).not.toContain('year of Co-op Pass')
  expect(home).toContain('/account?tab=pass"')
  expect(await html('discover.stx')).toContain('data-testid="membership-pass-ticket"')
}, 30_000)
