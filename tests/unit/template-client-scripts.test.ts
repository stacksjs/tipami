import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { manageView } from '../../app/Actions/Merchant/manage'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'
import { installTemplateDom } from '../support/template-dom'

/**
 * Client scripts that broke in the browser while every test passed, run the
 * way a browser runs them: `mount(template, { runScripts: true })` from
 * `@stacksjs/stx/testing` starts the signals runtime, the page's modules and
 * each `<script client>`, and `unmount()` releases them as a navigation does.
 *
 * Every request goes to a stubbed `fetch`, as in the app's other client tests.
 *
 * Elements are looked up by attribute, not `#id`: very-happy-dom's id lookup
 * (`#id`, getElementById) does not find markup the runtime inserted for an
 * `:if` or `:for`, though `[id="..."]` does.
 */

const ROOT = process.cwd()
const database = refreshDatabase()
installTemplateDom()

// After the DOM: the testing module reads the document it is given at mount.
const { cleanup, mount } = await import('@stacksjs/stx/testing')

const stxOptions = {
  root: ROOT,
  componentsDir: join(ROOT, 'resources/components'),
  partialsDir: join(ROOT, 'resources/partials'),
  layoutsDir: join(ROOT, 'resources/layouts'),
  buildMode: 'serve',
  cache: false,
} as never

type Reply = Response | Promise<Response> | Error
type Route = (url: string, init?: RequestInit) => Reply | undefined

/** A fetch that answers from `route`, and with a 404 for anything it does not know. */
function stubFetch(route: Route) {
  const calls: string[] = []
  const spy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    const reply = route(url, init)
    if (reply instanceof Error)
      throw reply
    return reply ?? Response.json({ message: 'Not found' }, { status: 404 })
  }) as unknown as typeof fetch)
  return { calls, spy }
}

function settle(ms = 80): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitUntil(condition: () => boolean, what: string, timeout = 5_000): Promise<void> {
  const until = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > until)
      throw new Error(`Timed out waiting for ${what}`)
    await settle(20)
  }
}

function button(text: RegExp): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(candidate => text.test(candidate.textContent ?? ''))
  if (!found)
    throw new Error(`No button reads ${text}`)
  return found as HTMLButtonElement
}

function type(input: Element, value: string): void {
  ;(input as HTMLInputElement).value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('farm share delivery address (resources/views/shares.stx)', () => {
  const share = {
    id: 5,
    status: 'active',
    fulfilment: 'delivery',
    farmSlug: 'hof-test',
    farmName: 'Hof Test',
    planName: 'Gemüsekiste',
    priceCents: 2500,
    currency: 'eur',
    cadence: 'weekly',
    nextBoxAt: '2026-12-24',
    boxesDelivered: 0,
    market: 'berlin',
    addressNeedsConfirmation: false,
    paidBoxPending: false,
    latestBox: null,
  }

  async function confirmAnAddress(confirm: Route) {
    // The cookie the server sets with the page, which every write sends back.
    document.cookie = 'X-CSRF-Token=test-csrf; path=/'
    const fetched = stubFetch((url, init) => url === '/api/csa/mine' ? Response.json({ data: [share] }) : confirm(url, init))
    const file = join(ROOT, 'resources/views/shares.stx')
    const wrapper = await mount(readFileSync(file, 'utf8'), { filePath: file, runScripts: true, stxOptions } as never)
    await waitUntil(() => document.querySelector('section[aria-labelledby="active-shares-heading"]') !== null, 'the active share')

    button(/Change delivery address/).click()
    await waitUntil(() => document.querySelector('input[autocomplete="address-line1"]') !== null, 'the address form')
    type(document.querySelector('input[autocomplete="address-line1"]')!, 'Lindenstraße 4')
    type(document.querySelector('input[autocomplete="address-level2"]')!, 'Wuppertal')
    button(/^\s*Save/).click()
    return { wrapper, fetched }
  }

  test('a refused address says why it was refused', async () => {
    const { wrapper, fetched } = await confirmAnAddress(url => url === '/api/addresses/confirm'
      ? Response.json({ message: 'Hof Test does not deliver to that street.' }, { status: 422 })
      : undefined)

    await waitUntil(() => document.querySelector('fieldset [role="alert"]') !== null, 'the refusal')
    expect(document.querySelector('fieldset [role="alert"]')!.textContent!.trim()).toBe('Hof Test does not deliver to that street.')
    expect(fetched.calls).toContain('POST /api/addresses/confirm')
    expect(fetched.calls).not.toContain('GET /api/csrf')
    expect(fetched.calls.some(call => call.includes('/address') && call.includes('/api/csa/mine/'))).toBe(false)
    expect(wrapper.scriptErrors()).toEqual([])
    fetched.spy.mockRestore()
  })

  test('an address that could not be checked says the change was not saved', async () => {
    const { wrapper, fetched } = await confirmAnAddress(url => url === '/api/addresses/confirm'
      ? new TypeError('Failed to fetch')
      : undefined)

    await waitUntil(() => document.querySelector('fieldset [role="alert"]') !== null, 'the failure')
    expect(document.querySelector('fieldset [role="alert"]')!.textContent!.trim()).toBe('That change could not be saved. Please try again.')
    expect(fetched.calls).toContain('POST /api/addresses/confirm')
    expect(wrapper.scriptErrors()).toEqual([])
    fetched.spy.mockRestore()
  })
})

describe('dining tabs on the merchant page (resources/views/manage.stx)', () => {
  test('each open tab shows what is left to pay, in the market\'s money', async () => {
    let closed = false
    seedMarketAndBusiness(database, 'pico-tabs', { name: 'Pico Tabs', type: 'restaurant', offers_dine_in: 1 })
    const view = await manageView('pico-tabs')
    expect(view?.business.offersDineIn).toBe(true)

    localStorage.setItem('tipami.auth', 'signed-in:test')
    const fetched = stubFetch((url) => {
      if (url === '/api/me') {
        return Response.json({
          data: {
            user: { id: 1, name: 'Mara', email: 'mara@example.test' },
            roles: ['merchant'],
            permissions: [],
            businesses: [{ id: 1, slug: 'pico-tabs', name: 'Pico Tabs', type: 'restaurant', city: 'Wuppertal', offersDineIn: true, role: 'owner' }],
            courier: null,
            surfaces: [],
          },
        })
      }
      if (url === '/api/manage/pico-tabs')
        return Response.json({ data: view })
      if (url === '/api/manage/pico-tabs/dine-tabs') {
        return Response.json({
          data: [{ id: 41, tableName: '4', status: 'awaiting_payment', rounds: 2, totalCents: 3450, paidCents: 0, outsideCents: 0, remainingCents: closed ? 0 : 3450, currency: 'usd', canCloseEmpty: false, hasPayments: false, unpaidShares: closed ? [] : [{ number: 1, amountCents: 3450 }] }],
        })
      }
      if (url === '/api/manage/pico-tabs/dine-tabs/41/shares/1/close') {
        closed = true
        return Response.json({ data: { closed: true } })
      }
      return undefined
    })

    const file = join(ROOT, 'resources/views/manage.stx')
    const wrapper = await mount(readFileSync(file, 'utf8'), { filePath: file, runScripts: true, stxOptions } as never)
    await waitUntil(() => /#41/.test(document.querySelector('[id="dine-tabs"]')?.textContent ?? ''), 'the dining tab')

    const tab = document.querySelector('[id="dine-tabs"] li')!
    expect(tab.textContent).toContain('$34.50')
    expect(fetched.calls).toContain('GET /api/manage/pico-tabs/dine-tabs')

    // A guest paid the last share in cash: staff confirm it, and the share leaves the list.
    const button = (label: string) => [...document.querySelectorAll('[id="dine-tabs"] button')].filter(node => node.textContent?.trim() === label)
    const closeCall = 'POST /api/manage/pico-tabs/dine-tabs/41/shares/1/close'
    ;(button('Paid here')[0] as HTMLElement).click()
    await waitUntil(() => button('Paid here').length === 2, 'the confirmation')
    expect(fetched.calls).not.toContain(closeCall)
    ;(button('Paid here')[1] as HTMLElement).click()
    await waitUntil(() => closed && button('Paid here').length === 0, 'the closed share')
    expect(fetched.calls).toContain(closeCall)
    expect(wrapper.scriptErrors()).toEqual([])
    fetched.spy.mockRestore()
  })
})

describe('courier handover (resources/components/CourierHandover.stx)', () => {
  test('leaving a stop drops a thread load still in flight, and the teardown throws nothing', async () => {
    let answer: (response: Response) => void = () => {}
    const fetched = stubFetch(url => url === '/api/courier/7/orders/9/messages'
      ? new Promise<Response>((resolve) => { answer = resolve })
      : undefined)
    const warned = spyOn(console, 'warn')
    const failed = spyOn(console, 'error')
    const reported = () => [...warned.mock.calls, ...failed.mock.calls].map(call => call.map(String).join(' ')).filter(line => line.startsWith('[stx]'))
    const changes = (globalThis as { __handoverChanges?: number })
    changes.__handoverChanges = 0

    const wrapper = await mount(`<script client>
const stop = state({ type: 'dropoff', stopId: 3, orderId: 9, status: 'arrived', dropoffOption: 'door', unreadMessages: 2, instructionPhotos: [], guidePhoto: '', proofPhoto: '' })
function changed() { globalThis.__handoverChanges += 1 }
</script>
<div><CourierHandover :courierId="7" :stop="stop()" @changed="changed()" /></div>`, { runScripts: true, stxOptions })

    // The buyer has written twice: open the thread, and leave the stop
    // before the messages arrive.
    const toggle = document.querySelector('[data-courier-handover] button[aria-expanded]') as HTMLElement
    toggle.click()
    await waitUntil(() => fetched.calls.includes('GET /api/courier/7/orders/9/messages'), 'the thread request')
    wrapper.unmount()

    answer(Response.json({ data: { messages: [{ id: 1, body: 'Ring twice', at: '2026-12-21 10:00:00', mine: false }] } }))
    await settle()

    // Read after the stop was left, the messages would have told a console
    // that is gone to read its state again.
    expect(changes.__handoverChanges).toBe(0)
    expect(reported()).toEqual([])
    expect(wrapper.scriptErrors()).toEqual([])

    delete changes.__handoverChanges
    warned.mockRestore()
    failed.mockRestore()
    fetched.spy.mockRestore()
  })
})
