import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { translateFor } from '../../app/Actions/Locale/translate'
import { refreshDatabase } from '../support/database'
import { installTemplateDom } from '../support/template-dom'

/**
 * "Nothing here" and "could not be read" are different news. A failed request
 * says it failed and can be tried again, and what was already on the screen
 * stays there.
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

type Answer = (url: string, init?: RequestInit) => Response | undefined

// The page's own events go to its window; Bun's global one only takes Bun's events.
const dispatched = spyOn(globalThis, 'dispatchEvent').mockImplementation(event => window.dispatchEvent(event))
afterAll(() => dispatched.mockRestore())

let fetched: ReturnType<typeof spyOn> | undefined
const down = () => Response.json({}, { status: 503 })
const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))
const words = () => (document.body.textContent ?? '').replace(/\s+/g, ' ')

afterEach(() => {
  cleanup()
  // The router reads the next page's payload when it navigates; a second mount has no router.
  delete (window as any).__STX_CLIENT_PAYLOAD__
  fetched?.mockRestore()
  localStorage.clear()
})

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 6_000
  while (!condition()) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${what}. On screen: ${words().replace(/\{"[^}]*\}/g, '').slice(-700)}`)
    await settle(20)
  }
}

function answers(answer: Answer) {
  document.cookie = 'X-CSRF-Token=test-csrf; path=/'
  fetched?.mockRestore()
  const calls: string[] = []
  fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    return answer(url, init) ?? Response.json({}, { status: 404 })
  }) as unknown as typeof fetch)
  return calls
}

async function render(markup: string, name = '_failed-load.stx') {
  return await mount(markup, { filePath: join(ROOT, 'resources/views', name), runScripts: true, stxOptions } as never)
}

async function page(name: string) {
  const file = join(ROOT, 'resources/views', name)
  return await mount(readFileSync(file, 'utf8'), { filePath: file, runScripts: true, stxOptions } as never)
}

/** Whether an element that reads this is on screen, rather than in a hidden branch. */
function shown(text: RegExp): boolean {
  return Array.from(document.querySelectorAll('main p, main a, main h2')).some((node) => {
    for (let at: Element | null = node; at; at = at.parentElement) {
      if ((at as HTMLElement).hidden || (at as HTMLElement).style?.display === 'none')
        return false
    }
    return text.test(node.textContent ?? '')
  })
}

function press(text: RegExp): void {
  const found = Array.from(document.querySelectorAll('button')).find(candidate => text.test(candidate.textContent ?? ''))
  if (!found)
    throw new Error(`No button reads ${text}`)
  ;(found as HTMLButtonElement).click()
}

describe('a list that could not be read', () => {
  test('trending dishes say so, and come back on retry', async () => {
    let up = false
    answers(url => url.includes('/trending-dishes')
      ? up ? Response.json({ data: [{ businessSlug: 'nonna', dishName: 'Cacio e Pepe', businessName: 'Nonna', city: 'LA', priceCents: 1900, currency: 'usd', mentions: 3, ratingAverage: 0, photo: '', photoBlur: '', hue: 1, hueEnd: 2 }] }) : down()
      : undefined)
    await render('<TrendingDishesRail />')
    await until(() => words().includes('Trending dishes could not be loaded.'), 'the failure')
    up = true
    press(/Try again|Retry/)
    await until(() => words().includes('Cacio e Pepe'), 'the dishes')
    expect(words()).not.toContain('could not be loaded')
  })

  test('rescue bags do not claim there are none', async () => {
    let up = false
    answers(url => url.includes('/api/surplus') ? up ? Response.json({ data: [] }) : down() : undefined)
    await render('<RescueBagsRail />')
    await until(() => words().includes('Rescue bags could not be loaded.'), 'the failure')
    const failed = words()
    up = true
    press(/Try again|Retry/)
    await until(() => !words().includes('could not be loaded'), 'the empty list')
    expect(words()).not.toBe(failed)
  })

  test('farm shares do not claim there are none', async () => {
    answers(url => url === '/api/csa/mine' ? down() : undefined)
    await page('shares.stx')
    await until(() => words().includes('Your farm shares could not be loaded.'), 'the failure')
  })
})

test('leaving a farm share asks first, and keeping it changes nothing', async () => {
  const share = { id: 5, status: 'active', fulfilment: 'pickup', farmSlug: 'hof', farmName: 'Hof', planName: 'Kiste', priceCents: 2500, currency: 'eur', cadence: 'weekly', nextBoxAt: '2026-12-24', boxesDelivered: 0, market: 'berlin', addressNeedsConfirmation: false, paidBoxPending: false, latestBox: null }
  const calls = answers(url => url === '/api/csa/mine' ? Response.json({ data: [share] }) : url.includes('/api/csa/mine/5/') ? Response.json({ data: {} }) : undefined)
  await page('shares.stx')
  await until(() => words().includes('Kiste'), 'the share')
  press(/^\s*Leave/)
  await until(() => words().includes('Leave this share?'), 'the question')
  expect(calls.filter(call => call.startsWith('POST'))).toEqual([])
  press(/Keep my share/)
  await until(() => !words().includes('Leave this share?'), 'the question to go')
  expect(calls.filter(call => call.startsWith('POST'))).toEqual([])
  press(/^\s*Leave/)
  await until(() => words().includes('Leave this share?'), 'the question again')
  press(/Yes, leave/)
  await until(() => calls.some(call => call.startsWith('POST')), 'the request')
  expect(calls.filter(call => call.startsWith('POST'))).toHaveLength(1)
})

test('the home shortcuts lead where they say', async () => {
  answers(() => undefined)
  await render('<HomeQuickHub />')
  const links = Array.from(document.querySelectorAll('a')).map(link => ({ text: (link.textContent ?? '').trim(), href: link.getAttribute('href') ?? '' }))
  const href = (text: RegExp) => links.filter(link => text.test(link.text)).map(link => link.href)
  expect(href(/30 min/)[0]).toContain('maxEta=30')
  expect(href(/30 min/)[0]).not.toContain('open')
  expect(href(/^Offers/)).toHaveLength(1)
  expect(href(/^Offers/)[0]).toContain('offers=1')
  expect(href(/Best Overall/i)[0]).toContain('sort=rating')
  expect(new Set(links.map(link => link.href)).size).toBe(links.length)
})

describe('the kitchen board', () => {
  const account = { user: { id: 1, name: 'Cook', email: 'cook@example.test' }, roles: ['merchant'], permissions: [], courier: null, surfaces: [], businesses: [{ id: 3, slug: 'nonna', name: 'Nonna', type: 'restaurant', city: 'LA', offersDineIn: false, role: 'owner' }] }
  const ticket = { id: 9, number: 'T-0009', status: 'PENDING', orderType: 'PICKUP', placedAt: '2026-12-22T19:00:00Z', totalCents: 1900, currency: 'usd', customerName: 'Ada', items: [{ id: 1, name: 'Cacio e Pepe', quantity: 1, modifiers: [], notes: '', person: '', substitution: null }], canSubstitute: false, note: '', giftMessage: '', giftRecipient: '', priority: false }
  const board = { business: { id: 3, slug: 'nonna', name: 'Nonna', type: 'restaurant', currency: 'usd', timeZone: 'America/Los_Angeles', selfDelivery: false, isFarm: false, isHomeKitchen: false }, active: [ticket], completed: [], today: { orders: 1, grossCents: 1900, netCents: 1700 } }

  async function kitchen(answer: () => Response, me: () => Response = () => Response.json({ data: account })) {
    const session = await import('../../resources/functions/session')
    session.forgetMe()
    localStorage.setItem('tipami.auth', 'signed-in:test')
    answers(url => url === '/api/me' ? me() : url.endsWith('/board') ? answer() : undefined)
    await page('kitchen.stx')
  }

  // The board reads itself again every eight seconds; here, almost at once.
  const wait = globalThis.setTimeout
  beforeEach(() => {
    globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => wait(run, ms >= 5_000 && ms < 100_000 ? 60 : ms, ...rest)) as typeof setTimeout
  })
  afterEach(() => {
    globalThis.setTimeout = wait
  })

  test('keeps the tickets when a refresh fails, and says they are old', async () => {
    let answer = () => Response.json({ data: board })
    await kitchen(() => answer())
    await until(() => words().includes('Cacio e Pepe'), 'the ticket')
    expect(document.querySelector('[data-testid="kitchen-stale"]')).toBeNull()

    answer = down
    await until(() => /Not updating since \d/.test(words()), 'the warning')
    expect(words()).toContain('Cacio e Pepe')

    answer = () => Response.json({}, { status: 401 })
    await until(() => words().includes('You have been signed out, so this board stopped at'), 'the sign-out')
    expect(words()).toContain('Cacio e Pepe')
  })

  test('an account that cannot be read is not called signed out', async () => {
    await kitchen(() => Response.json({ data: board }), down)
    await until(() => words().includes('The board could not be loaded.'), 'the failure')
    expect(shown(new RegExp(translateFor('operator.sign_in_first', 'en').slice(0, 20)))).toBe(false)
  })

  test('the failure goes once the restaurants to choose from are there', async () => {
    let up = false
    const second = { ...account.businesses[0]!, id: 4, slug: 'zia', name: 'Zia' }
    await kitchen(() => Response.json({ data: board }), () => up ? Response.json({ data: { ...account, businesses: [...account.businesses, second] } }) : down())
    await until(() => words().includes('The board could not be loaded.'), 'the failure')
    up = true
    await until(() => shown(/^\s*Zia/), 'the chooser')
    expect(shown(/The board could not be loaded/)).toBe(false)
  })

  test('says a board failed to load, without calling it missing', async () => {
    await kitchen(down)
    await until(() => words().includes('The board could not be loaded.'), 'the failure')
  })

  test('an expired sign-in is asked to sign in, not to try again', async () => {
    await kitchen(down, () => Response.json({}, { status: 401 }))
    await until(() => /Sign in/i.test(words()), 'the sign-in')
    expect(words()).not.toContain('The board could not be loaded.')
  })
})

describe('who is signed in', () => {
  test('a lost request is asked again, and a refusal is taken as the answer', async () => {
    const session = await import('../../resources/functions/session')
    localStorage.setItem('tipami.auth', 'signed-in:test')
    let asked = 0
    session.forgetMe()
    answers(url => url === '/api/me' ? ++asked < 2 ? down() : Response.json({ data: { user: { id: 1 } } }) : undefined)
    expect((await session.me())?.user.id).toBe(1)
    expect(asked).toBe(2)

    asked = 0
    session.forgetMe()
    answers((url) => {
      asked += url === '/api/me' ? 1 : 0
      return Response.json({}, { status: 401 })
    })
    expect(await session.me()).toBeNull()
    expect(await session.me()).toBeNull()
    expect(asked).toBe(1)
    expect(session.accountUnavailable()).toBe(false)

    // Down for good: no answer, and the next caller asks afresh.
    session.forgetMe()
    answers(() => down())
    expect(await session.me()).toBeNull()
    expect(session.accountUnavailable()).toBe(true)
    answers(() => Response.json({ data: { user: { id: 2 } } }))
    expect((await session.me())?.user.id).toBe(2)
    expect(session.accountUnavailable()).toBe(false)
    session.forgetMe()
  })
})

test('manage does not say "you run nothing" when the account could not be read', async () => {
  const session = await import('../../resources/functions/session')
  session.forgetMe()
  localStorage.setItem('tipami.auth', 'signed-in:test')
  answers(() => down())
  await page('manage.stx')
  await until(() => shown(/Your restaurant could not be loaded/), 'the failure')
  expect(shown(new RegExp(`${translateFor('operator.sign_in_first', 'en').slice(0, 20)}|${translateFor('operator.nothing_to_manage', 'en').slice(0, 30)}`, 'i'))).toBe(false)
  session.forgetMe()
})

test('another day never keeps the times of the day before it', async () => {
  let up = true
  const calls = answers((url, init) => {
    if (init?.method === 'POST')
      return Response.json({ data: {} })
    if (!url.includes('/reservations?'))
      return undefined
    return up ? Response.json({ data: { today: '2026-12-22', date: '2026-12-22', slots: [{ time: '19:00', label: '7:00 PM' }] } }) : down()
  })
  await render('<PlaceReservationCard slug="nonna" />')
  await until(() => words().includes('7:00 PM'), 'the times')
  up = false
  press(/Tomorrow/)
  await until(() => words().includes('could not be loaded'), 'the failure')
  expect(words()).not.toContain('7:00 PM')
  expect(calls.filter(call => call.startsWith('POST'))).toEqual([])
})

test('reviews in a new order that fail to load offer another try, not a second page', async () => {
  const { placeHandlers } = await import('../../resources/functions/place-page')
  const signal = (value: any) => Object.assign(() => value, { set: (next: any) => { value = next } })
  const signals: any = new Proxy({ slug: 'nonna' } as any, { get: (all, key) => key in all ? all[key] : all[key] = signal({}) })
  signals.reviews = signal([])
  signals.reviewSort = signal('newest')
  signals.reviewQuery = signal('')
  let up = true
  answers(url => url.includes('/reviews?') ? up ? Response.json({ data: { reviews: [{ id: 1 }], pagination: { has_more_pages: true }, stats: {}, canReview: false } }) : down() : undefined)
  const { loadReviews } = placeHandlers(signals)
  await loadReviews()
  expect(signals.reviewPage().hasMore).toBe(true)
  up = false
  await loadReviews()
  expect(signals.reviewPage()).toMatchObject({ hasMore: false })
  expect(signals.reviewPage().error).toBeTruthy()
})

describe('the restaurant and claims pages', () => {
  for (const [file, path, message] of [
    ['manage.stx', '/api/manage/', 'Your restaurant could not be loaded.'],
    ['claims.stx', '/api/claims', 'Could not load'],
  ] as const) {
    test(`${file} says it failed instead of showing a stranger's page`, async () => {
      const session = await import('../../resources/functions/session')
      session.forgetMe()
      localStorage.setItem('tipami.auth', 'signed-in:test')
      const account = { user: { id: 1, name: 'A', email: 'a@example.test' }, roles: ['owner'], permissions: ['manage:claims'], courier: null, surfaces: [], businesses: [{ id: 3, slug: 'nonna', name: 'Nonna', type: 'restaurant', city: 'LA', offersDineIn: false, role: 'owner' }] }
      answers(url => url === '/api/me' ? Response.json({ data: account }) : url.startsWith(path) ? down() : undefined)
      await page(file)
      await until(() => Array.from(document.querySelectorAll('[role="status"]')).some(note => (note.textContent ?? '').includes(message)), 'the failure')
      session.forgetMe()
    })
  }
})
