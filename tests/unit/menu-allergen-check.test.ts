import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { translateFor } from '../../app/Actions/Locale/translate'
import { createViewerDietary, DIETARY_SLOW_MS } from '../../resources/functions/viewer-dietary'
import { aProduct } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'
import { down, mountedPages } from '../support/mounted-page'

/**
 * A menu with no warnings on it reads as a menu that is safe. When the
 * reader's allergens could not be read, that is said above the dishes.
 */

const { answers, database, page, settle, signIn, until, words } = await mountedPages('https://tipami.test/places/nonna')
const profile = { dietaryTags: ['vegan'], allergenExclusions: ['nuts'] }

function signal<T>(initial: T) {
  let value = initial
  return Object.assign(() => value, { set: (next: T) => { value = next } })
}

// The wait before "still checking" is said; here, almost at once.
const wait = globalThis.setTimeout
beforeEach(() => {
  globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => wait(run, ms === DIETARY_SLOW_MS ? 30 : ms, ...rest)) as typeof setTimeout
})
afterEach(() => {
  globalThis.setTimeout = wait
})

describe('reading the reader\'s allergens', () => {
  test('nobody signed in has nothing to check', async () => {
    const calls = answers(() => undefined)
    const dietary = createViewerDietary(signal)
    await dietary.ask()
    expect(dietary.check()).toBe('none')
    expect(calls).toEqual([])
  })

  test('is known only from an answer that carries the list', async () => {
    await signIn()
    answers(() => Response.json({ data: profile }))
    const dietary = createViewerDietary(signal)
    await dietary.ask()
    expect(dietary.check()).toBe('known')
    expect(dietary.viewer()).toEqual(profile)
  })

  test.each([
    ['a server error', down],
    ['a refusal that is not about signing in', () => new Response('', { status: 429 })],
    ['a lost connection', () => Promise.reject(new TypeError('offline'))],
    ['an answer without the list', () => Response.json({ data: { dietaryTags: [] } })],
    ['an answer that is not JSON', () => new Response('<html>')],
  ])('is not known after %s, until a retry works', async (_, broken) => {
    await signIn()
    let answer: () => Response | Promise<Response> = broken
    answers(() => answer())
    const dietary = createViewerDietary(signal)
    await dietary.ask()
    expect(dietary.check()).toBe('failed')
    answer = () => Response.json({ data: profile })
    dietary.retry()
    // The warning stays up while the retry runs.
    expect(dietary.check()).toBe('failed')
    await settle()
    expect(dietary.check()).toBe('known')
  })

  test('an ended sign-in is nobody signed in', async () => {
    await signIn()
    answers(() => new Response('', { status: 401 }))
    const dietary = createViewerDietary(signal)
    await dietary.ask()
    expect(dietary.check()).toBe('none')
  })

  test('says it is still checking when the answer takes its time', async () => {
    await signIn()
    let answer: (response: Response) => void = () => {}
    answers(() => new Promise<Response>((resolve) => { answer = resolve }))
    const dietary = createViewerDietary(signal)
    const asked = dietary.ask()
    expect(dietary.check()).toBe('asking')
    await settle(80)
    expect(dietary.check()).toBe('slow')
    answer(Response.json({ data: profile }))
    await asked
    expect(dietary.check()).toBe('known')
  })

  test('one person\'s list never lands on the next one', async () => {
    await signIn()
    let answer: (response: Response) => void = () => {}
    answers(() => new Promise<Response>((resolve) => { answer = resolve }))
    let reset = 0
    const dietary = createViewerDietary(signal, () => { reset++ })
    const asked = dietary.ask()
    await settle()
    localStorage.removeItem('tipami.auth')
    dietary.accountChanged()
    answer(Response.json({ data: profile }))
    await asked
    expect(dietary.viewer()).toEqual({ dietaryTags: [], allergenExclusions: [] })
    expect(dietary.check()).toBe('none')
    expect(reset).toBe(1)
  })
})

test('the place page says it above the dishes, and its button asks again', async () => {
  const { businessId } = seedMarketAndBusiness(database, 'nonna')
  database.seed('products', [aProduct({ business_id: businessId, name: 'Satay', allergens: '["nuts"]' })])

  await signIn()
  let answer = down
  answers(url => url === '/api/profile' ? answer() : undefined)
  await page('places/[slug].stx', { context: { params: { slug: 'nonna' } } })
  const warning = translateFor('story.place_allergens_failed', 'en')
  await until(() => words().includes(warning), 'the warning')
  expect(words().indexOf(warning)).toBeLessThan(words().indexOf('Satay'))
  answer = () => Response.json({ data: profile })
  document.querySelector<HTMLButtonElement>('[data-testid="menu-allergens-failed"] button')!.click()
  await until(() => !words().includes(warning), 'the warning to go')
  expect(words()).toContain(translateFor('tipami_features.menu_hide_allergens', 'en'))
})
