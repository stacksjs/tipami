import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { installTemplateDom } from '../support/template-dom'

/** The two ends of a sold-out dish on the web: the kitchen's question and the buyer's answer. */

const ROOT = process.cwd()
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

let fetched: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  cleanup()
  fetched?.mockRestore()
})

const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms))
const button = (text: RegExp) => Array.from(document.querySelectorAll('button')).find(candidate => text.test(candidate.textContent ?? '')) as HTMLButtonElement | undefined

async function show(markup: string, script: string, answer: (url: string, init?: RequestInit) => Response) {
  document.cookie = 'X-CSRF-Token=test-csrf; path=/'
  const writes: Array<{ url: string, body: any }> = []
  fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (init?.method && init.method !== 'GET')
      writes.push({ url, body: JSON.parse(String(init.body)) })
    return answer(url, init)
  }) as unknown as typeof fetch)
  await mount(`<script client>\n${script}\n</script>\n<main>${markup}</main>`, { filePath: join(ROOT, 'resources/views/_substitution-test.stx'), runScripts: true, stxOptions } as never)
  await settle()
  return writes
}

const swap = {
  uuid: 'swap-1', status: 'proposed', originalName: 'Cacio e Pepe', replacementProductId: 323, replacementName: 'Tiramisu',
  replacementAllergens: ['dairy', 'egg'], creditCents: 0, note: 'So sorry!',
}

describe('the buyer', () => {
  const page = (row: object, status = 'PROCESSING') => [
    '<TrackSubstitutions :code="code()" :order="order()" />',
    `const code = state('track-1')\nconst order = state(${JSON.stringify({ status, currency: 'usd', substitutions: [row] })})`,
  ] as const

  test('sees the dish, what replaces it and what that contains, and says yes once', async () => {
    const writes = await show(...page(swap), () => Response.json({ data: {} }))
    const text = document.body.textContent!
    expect(text).toContain('Cacio e Pepe is sold out. Tiramisu instead?')
    expect(text).toContain('So sorry!')
    expect(text).toMatch(/dairy, egg/i)

    const yes = button(/swap it/)!
    yes.click()
    yes.click()
    await settle()
    expect(writes).toEqual([{ url: '/api/orders/track-1/substitutions/swap-1/respond', body: { accept: true } }])
  })

  test('is told when the answer did not go through', async () => {
    await show(...page(swap), () => Response.json({ message: 'The kitchen took this back.' }, { status: 409 }))
    button(/No, thanks/)!.click()
    await settle()
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('The kitchen took this back.')
  })

  test('is not asked once the food has left, and reads what came of it', async () => {
    await show(...page({ ...swap, status: 'accepted', creditCents: 880 }, 'SHIPPED'), () => Response.json({}))
    expect(button(/swap it/)).toBeUndefined()
    expect(document.body.textContent).toContain('Cacio e Pepe was swapped for Tiramisu.')
    expect(document.body.textContent).toContain('$8.80')
  })
})

describe('the kitchen', () => {
  const board = [
    '<KitchenSoldOut :slug="slug()" :currency="currency()" :line="line()" />',
    `const slug = state('nonna-pia')\nconst currency = state('usd')\nconst line = state({ orderId: 621, itemId: 7, name: 'Cacio e Pepe' })`,
  ] as const

  test('chooses a replacement from its own menu before it can ask', async () => {
    const writes = await show(...board, url => url.endsWith('/choices')
      ? Response.json({ data: [{ id: 323, name: 'Tiramisu', priceCents: 1100 }] })
      : Response.json({ data: {} }, { status: 201 }))
    const ask = button(/Ask the customer/)!
    expect(ask.disabled).toBe(true)

    const select = document.querySelector('select')!
    select.value = '323'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    expect(ask.disabled).toBe(false)
    ask.click()
    await settle()
    expect(writes).toEqual([{ url: '/api/merchant/nonna-pia/orders/621/substitutions', body: { orderItemId: 7, replacementProductId: 323, note: '' } }])
  })

  test('can still leave the dish out when the menu could not be read', async () => {
    const writes = await show(...board, url => url.endsWith('/choices') ? Response.json({}, { status: 500 }) : Response.json({ data: {} }, { status: 201 }))
    button(/Ask the customer/)!.click()
    await settle()
    expect(writes[0]?.body).toMatchObject({ replacementProductId: null })
  })
})
