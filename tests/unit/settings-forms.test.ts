import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { db } from '@stacksjs/database/runtime'
import { getMarketplaceConfig, invalidateMarketplaceConfigCache, saveMarketplaceConfigOverride } from '../../app/Actions/Config/marketplace'
import { refreshDatabase } from '../support/database'
import { installTemplateDom } from '../support/template-dom'

/**
 * A settings form starts with example values. Until the saved ones have been
 * read into it, saving would write the examples over them.
 */

const ROOT = process.cwd()
refreshDatabase()
installTemplateDom()
const { cleanup, mount } = await import('@stacksjs/stx/testing')
const stxOptions = {
  root: ROOT,
  componentsDir: join(ROOT, 'resources/components'),
  partialsDir: join(ROOT, 'resources/partials'),
  layoutsDir: join(ROOT, 'resources/layouts'),
  buildMode: 'serve',
  cache: false,
} as never

// The page announces on the browser's global, where the window's own listeners are.
const dispatched = spyOn(globalThis, 'dispatchEvent').mockImplementation(event => window.dispatchEvent(event))
afterAll(() => {
  dispatched.mockRestore()
})

let fetched: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  cleanup()
  fetched?.mockRestore()
  invalidateMarketplaceConfigCache()
})

const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms))

async function show(markup: string, answer: (url: string) => Response) {
  document.cookie = 'X-CSRF-Token=test-csrf; path=/'
  const writes: string[] = []
  fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (init?.method && init.method !== 'GET')
      writes.push(`${url} ${init.body}`)
    return answer(url)
  }) as unknown as typeof fetch)
  await mount(markup, { filePath: join(ROOT, 'resources/views/_settings-test.stx'), runScripts: true, stxOptions } as never)
  await settle()
  return writes
}

const buttons = (text: RegExp) => Array.from(document.querySelectorAll('button')).filter(candidate => text.test(candidate.textContent ?? '')) as HTMLButtonElement[]

describe('marketplace settings', () => {
  test('cannot be saved when the saved ones could not be loaded, and can be once they are', async () => {
    let up = false
    const saved = { features: { loyalty: false }, loyalty: { defaultTargetStamps: 9 } }
    const writes = await show('<AdminMarketplaceConfig />', () => up ? Response.json({ data: saved }) : Response.json({}, { status: 500 }))
    const [save] = buttons(/Save configuration/)
    expect(save!.disabled).toBe(true)
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('Could not load the saved settings')
    save!.click()
    await settle()
    expect(writes).toEqual([])

    up = true
    buttons(/Try again/)[0]!.click()
    await settle()
    expect(buttons(/Save configuration/)[0]!.disabled).toBe(false)
    buttons(/Save configuration/)[0]!.click()
    await settle()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('"defaultTargetStamps":9')
  })

  test('a save that cannot read the saved settings changes nothing', async () => {
    await saveMarketplaceConfigOverride({ loyalty: { defaultTargetStamps: 9 } } as never)
    const unsafe = db.unsafe.bind(db)
    const read = spyOn(db, 'unsafe').mockImplementation(((sql: string, values?: unknown[]) => {
      if (sql.includes('SELECT value_json'))
        throw new Error('database is locked')
      return unsafe(sql, values as never)
    }) as never)
    try {
      await expect(saveMarketplaceConfigOverride({ features: { readAloud: false } } as never)).rejects.toThrow('locked')
    }
    finally {
      read.mockRestore()
    }
    expect((await getMarketplaceConfig()).loyalty.defaultTargetStamps).toBe(9)
  })
})

describe('the stamp card and story editor', () => {
  test('has one stamp card form on the page, which waits for the saved card', async () => {
    const pages = ['MerchantGrowthTools', 'MerchantOwnerDashboard'].map(name => readFileSync(join(ROOT, `resources/components/${name}.stx`), 'utf8'))
    expect(pages.filter(source => source.includes('/loyalty`'))).toHaveLength(1)

    const writes = await show('<MerchantOwnerDashboard slug="a-shop" currency="usd" />', () => Response.json({}, { status: 500 }))
    for (const [tab, save] of [[/Story/, /Save (?:story|restaurant)/i], [/Stamp card/, /Save stamp card/]] as const) {
      buttons(tab)[0]!.click()
      await settle(40)
      const [submit] = buttons(save)
      expect(submit?.disabled, String(save)).toBe(true)
      submit!.click()
    }
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('could not be loaded')
    expect(writes).toEqual([])
  })
})

describe('the kitchen feature switches', () => {
  const saved = { loyaltyEnabled: false, rescueBagsEnabled: false, storyEnabled: true, groupOrderingEnabled: false, waitlistEnabled: true }
  const switches = () => Array.from(document.querySelectorAll('.feature-toggle-row')) as HTMLButtonElement[]

  test('show nothing to switch until the saved ones are read, and offer another try', async () => {
    let up = false
    const writes = await show('<MerchantOwnerDashboard slug="a-shop" currency="usd" />', url => up && url.endsWith('/features') ? Response.json({ data: saved }) : Response.json({}, { status: 500 }))
    buttons(/Features/)[0]!.click()
    await settle(40)
    expect(switches()).toHaveLength(0)
    expect(document.body.textContent).toContain('The feature settings could not be loaded')

    up = true
    // The dashboard's own notice has a retry too; the switches' one is the last on the page.
    const panel = Array.from(document.querySelectorAll('.storefront-empty')).find(node => node.textContent?.includes('The feature settings could not be loaded'))!
    ;(panel.querySelector('button') as HTMLButtonElement).click()
    await settle()
    expect(switches().map(row => row.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true', 'false', 'true'])
    expect(writes).toEqual([])
  })

  test('send only the one that was tapped', async () => {
    const writes = await show('<MerchantOwnerDashboard slug="a-shop" currency="usd" />', url => url.endsWith('/features') ? Response.json({ data: saved }) : Response.json({}, { status: 500 }))
    switches()[1]!.click()
    await settle()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toBe('/api/merchant/a-shop/features {"rescueBagsEnabled":true}')
  })
})
