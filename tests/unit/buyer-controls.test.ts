import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { translateFor } from '../../app/Actions/Locale/translate'
import { dismiss, PASS_OFFER, wasDismissed } from '../../resources/functions/dismissed'
import { mountedPages, reachable } from '../support/mounted-page'

/** Buttons a finger can hit and a screen reader can name, and choices that are remembered. */

const { answers, buttons, page, render, settle, signIn, until, visible, words } = await mountedPages('https://tipami.test/')
const en = (key: string, params?: Record<string, string>) => translateFor(key, 'en', params)
const shows = (selector: string) => Array.from(document.querySelectorAll(selector)).some(visible)

test('the party panel names its buttons, says what is chosen, and Escape gives the focus back', async () => {
  answers(() => Response.json({ data: [] }))
  await render('<main><DineOutDiscovery regionSlug="los-angeles" /></main>')
  await settle()
  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="dine-out-party"]')!
  trigger.click()
  await until(() => buttons(new RegExp(en('dine_out.party_increase'))).length === 1, 'the panel')
  const fewer = buttons(new RegExp(en('dine_out.party_decrease')))[0]!
  const more = buttons(new RegExp(en('dine_out.party_increase')))[0]!
  const choice = (key: string) => buttons(new RegExp(`^\\s*${en(key)}\\s*$`)).at(-1)!
  const choices = ['checkout.today', 'checkout.tomorrow', 'dine_out.anytime', 'dine_out.lunch', 'dine_out.dinner']
  for (const button of [fewer, more, ...choices.map(choice)])
    expect(reachable(button)).toBe(true)

  const pressed = () => choices.filter(key => choice(key).getAttribute('aria-pressed') === 'true')
  expect(pressed()).toEqual(['checkout.today', 'dine_out.anytime'])
  choice('checkout.tomorrow').click()
  choice('dine_out.dinner').click()
  fewer.click()
  await until(() => pressed().join() === 'checkout.tomorrow,dine_out.dinner', 'the choice')
  expect(fewer.disabled).toBe(true)

  more.focus()
  more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => buttons(new RegExp(en('dine_out.party_increase'))).length === 0, 'the panel to close')
  expect(document.activeElement).toBe(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})

describe('a closed Co-op Pass offer', () => {
  // The offer is only on the page where a pass can be bought.
  const before = process.env.TIPAMI_ALLOW_DEMO_PASS
  beforeAll(() => { process.env.TIPAMI_ALLOW_DEMO_PASS = 'true' })
  afterAll(() => {
    if (before === undefined)
      delete process.env.TIPAMI_ALLOW_DEMO_PASS
    else
      process.env.TIPAMI_ALLOW_DEMO_PASS = before
  })

  const dineOut = async () => { await render('<main><DineOutDiscovery regionSlug="los-angeles" /></main>') }
  const home = async () => { await page('index.stx') }

  test.each([
    ['the dine-out ticket', dineOut, '[data-testid="membership-pass-ticket"]'],
    ['the home strip', home, '[data-testid="home-pass-toast"]'],
  ])('%s is there until it is closed, and closing it is remembered', async (_, open, offer) => {
    answers(() => Response.json({ data: [] }))
    await open()
    await until(() => shows(offer), 'the offer')
    expect(wasDismissed(PASS_OFFER)).toBe(false)
    document.querySelector<HTMLButtonElement>(`${offer} button`)!.click()
    await until(() => !shows(offer), 'the offer to go')
    expect(wasDismissed(PASS_OFFER)).toBe(true)
  })

  test.each([
    ['the dine-out ticket', dineOut, '[data-testid="membership-pass-ticket"]', '[data-testid="dine-out-discovery"]'],
    ['the home strip', home, '[data-testid="home-pass-toast"]', '[data-testid="home-mobile-quick-dock"]'],
  ])('%s stays away on the next visit, wherever it was closed', async (_, open, offer, around) => {
    dismiss(PASS_OFFER)
    answers(() => Response.json({ data: [] }))
    await open()
    await settle(200)
    expect(document.querySelector(around)).not.toBeNull()
    expect(shows(offer)).toBe(false)
  })
})

test('hiding a listing is busy while it runs, and a failure is said in the page\'s words', async () => {
  await signIn()
  const row = { slug: 'nonna', name: 'Nonna', city: 'LA', type: 'home_kitchen', hidden: false, isPartner: true, isClaimed: false }
  let answer: (response: Response) => void = () => {}
  const calls = answers((url, init) => {
    if (url === '/api/me')
      return Response.json({ data: { user: { id: 1, name: 'Ops' }, roles: ['operations'], permissions: ['guards.read'], courier: null, surfaces: [], businesses: [] } })
    if (url.startsWith('/api/admin/listings?'))
      return Response.json({ data: [row] })
    if (init?.method === 'POST' && url.endsWith('/hide'))
      return new Promise<Response>((resolve) => { answer = resolve })
  })
  await page('admin.stx')
  const takeDown = new RegExp(en('admin.take_down'))
  await until(() => buttons(takeDown).length === 1, 'the listing')
  const button = buttons(takeDown)[0]!
  button.click()
  await until(() => button.disabled, 'the busy button')
  expect(button.getAttribute('aria-busy')).toBe('true')
  button.click()
  expect(calls.filter(call => call.startsWith('POST'))).toHaveLength(1)
  answer(Response.json({}, { status: 500 }))
  await until(() => words().includes(en('admin.update_failed')), 'the error')
  expect(buttons(takeDown)[0]!.disabled).toBe(false)
})
