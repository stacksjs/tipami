import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { translateFor } from '../../app/Actions/Locale/translate'
import { mountedPages } from '../support/mounted-page'

/** An action that did not go through says so, and what was typed is still there to send again. */

const { answers, buttons, press, render, settle, signIn, until, words } = await mountedPages('https://tipami.test/')
const en = (key: string) => translateFor(key, 'en')
const refused = (message?: string) => Response.json({ message }, { status: 422 })
const offline = () => Promise.reject(new TypeError('offline'))

const toasts: string[] = []
const heard = (event: Event) => { toasts.push(String((event as CustomEvent).detail?.message ?? '')) }
beforeEach(async () => {
  await signIn()
  toasts.length = 0
  window.addEventListener('tipami:toast', heard)
})
afterEach(() => window.removeEventListener('tipami:toast', heard))

function type(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
const valueOf = (selector: string) => (document.querySelector(selector) as HTMLInputElement).value

describe('a message to the kitchen', () => {
  const field = 'form input[type="text"]'

  async function open(send: (init?: RequestInit) => Response | Promise<Response>) {
    answers((url, init) => url.endsWith('/kitchen-messages')
      ? init?.method === 'POST' ? send(init) : Response.json({ data: { open: true, messages: [] } })
      : url.endsWith('/issues') ? Response.json({ data: [], canReport: false }) : undefined)
    await render(`<script client>const order = state({ status: 'PREPARING', handoff: { mine: true } })</script>
      <main><TrackOrderSupport code="abc" :order="order()" /></main>`)
    await until(() => document.querySelector(field) !== null, 'the field')
    type(field, 'No onions please')
    await settle()
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }

  test.each([['a server error', () => Response.json({}, { status: 503 })], ['no connection', offline]])('says it was not sent, and keeps it, on %s', async (_, send) => {
    await open(send)
    await until(() => words().includes(en('track_support.message_failed')), 'the error')
    expect(valueOf(field)).toBe('No onions please')
    expect(buttons(new RegExp(`^\\s*${en('track_support.send')}`))[0]?.disabled).toBe(false)
  })

  test('gives the kitchen\'s own reason, and forgets it once a message arrives', async () => {
    let answer = () => refused('This order is already on its way.')
    const keys: string[] = []
    await open((init) => {
      keys.push(JSON.parse(String(init?.body)).key)
      return answer()
    })
    await until(() => words().includes('This order is already on its way.'), 'the reason')
    answer = () => Response.json({ data: { messages: [{ id: 1, mine: true, sender: 'Ada', body: 'No onions please' }] } })
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => valueOf(field) === '', 'the field to clear')
    expect(words()).not.toContain('already on its way')
    // The second try carries the first one's key, so the kitchen keeps one line.
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(/^[a-z0-9-]{8,64}$/i)
    expect(keys[1]).toBe(keys[0]!)
  })
})

describe('adding a place to a list', () => {
  const list = { slug: 'noodles', title: 'Noodles', city: '', itemCount: 0 }

  test('keeps the note when it did not arrive', async () => {
    answers((url, init) => url === '/api/lists/mine' ? Response.json({ data: [list] }) : init?.method === 'POST' ? offline() : undefined)
    await render('<main><AddToListButton slug="nonna" city="LA" /></main>')
    press(new RegExp(en('social.add_to_list')))
    await until(() => document.querySelector('select') !== null, 'the lists')
    type(`input[aria-label="${en('social.list_note')}"]`, 'Go on a Tuesday')
    await settle()
    // The pill that opens the panel reads the same; the one in the panel comes after it.
    buttons(new RegExp(`^\\s*${en('social.add_to_list')}\\s*$`)).at(-1)!.click()
    await until(() => words().includes(en('common.action_failed')), 'the error')
    expect(valueOf(`input[aria-label="${en('social.list_note')}"]`)).toBe('Go on a Tuesday')
  })

  test('lists that could not be read are not an invitation to make a first one', async () => {
    let lists = () => Response.json({}, { status: 503 })
    answers(url => url === '/api/lists/mine' ? lists() : undefined)
    await render('<main><AddToListButton slug="nonna" city="LA" /></main>')
    press(new RegExp(en('social.add_to_list')))
    await until(() => words().includes(en('social.lists_failed')), 'the failure')
    expect(buttons(new RegExp(en('social.create_list_submit')))).toHaveLength(0)
    lists = () => Response.json({ data: [list] })
    press(/Try again|Retry/)
    await until(() => document.querySelector('select') !== null, 'the lists')
    expect(words()).not.toContain(en('social.lists_failed'))
  })
})

describe('the place page', () => {
  function signal<T>(initial: T) {
    let value = initial
    return Object.assign(() => value, { set: (next: T) => { value = next }, update: (change: (now: T) => T) => { value = change(value) } })
  }

  async function handlers(reviews: unknown[] = []) {
    const { placeHandlers } = await import('../../resources/functions/place-page')
    const page = { slug: 'nonna', saved: signal(false), reviews: signal(reviews), reviewPage: signal({}), reviewSort: signal('newest'), reviewQuery: signal(''), wroteOne: signal(false), stats: signal(null), canReview: signal(false), loadingReviews: signal(false), composer: signal({}), plans: signal([]), share: signal({}), claim: signal({}) }
    return { page, on: placeHandlers(page as never) }
  }

  test('the heart that was not saved says so and stays empty', async () => {
    const { page, on } = await handlers()
    answers(offline)
    await on.toggleSave()
    expect(page.saved()).toBe(false)
    expect(toasts).toEqual([en('common.action_failed')])
    answers(() => refused('Too many saves at once.'))
    await on.toggleSave()
    expect(toasts.at(-1)).toBe('Too many saves at once.')
  })

  test('a helpful vote that did not count says so', async () => {
    const { on } = await handlers([{ id: 7, votedByMe: false, helpfulCount: 0 }])
    answers(offline)
    await on.vote(7)
    expect(toasts).toEqual([en('common.action_failed')])
  })
})
