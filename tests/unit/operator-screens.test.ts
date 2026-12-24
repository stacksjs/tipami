import { describe, expect, test } from 'bun:test'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/**
 * The screens a business and a courier work on: what is sent when something
 * is switched, and what is said when it could not be.
 */

refreshDatabase()
const { all, answers, button, down, page, press, render, settle, shown, signedIn, type, until, words } = await templatePage()

const place = { id: 3, slug: 'hof', name: 'Hof', type: 'farm', city: 'Potsdam', offersDineIn: false, role: 'owner' }
const hours = [1, 2, 3, 4, 5, 6, 0].map(dayOfWeek => ({ dayOfWeek, isClosed: true, recorded: true, revision: 'r', intervals: [], lastIntervals: [] }))
const manageData = (type: string) => ({
  business: { id: 3, slug: 'hof', name: 'Hof', type, city: 'Potsdam', addressPrivate: false, currency: 'eur', offersDelivery: true, offersPickup: true, offersDineIn: false, selfDelivery: false, prepTimeMinutes: 45, deliveryRadiusMeters: 3000, ordersPaused: false, ordersPausedUntil: null },
  items: [],
  hours,
  counts: { tables: 0, unavailable: 0, openOrders: 0 },
})
const season = {
  market: 'Berlin',
  boxesNext: 2,
  activeMembers: 2,
  pausedMembers: 1,
  plans: [{ id: 1, name: 'Kiste', description: '', priceCents: 2500, cadence: 'weekly', feeds: '', dayOfWeek: 5, active: 2, paused: 1, isActive: true }],
  members: [
    { id: 1, name: 'Ada', planName: 'Kiste', status: 'active', fulfilment: 'pickup', nextBoxAt: '2026-12-25', pausedUntil: null, boxesDelivered: 0, hold: null },
    { id: 2, name: 'Bo', planName: 'Kiste', status: 'paused', fulfilment: 'pickup', nextBoxAt: '2027-01-08', pausedUntil: '2027-01-02', boxesDelivered: 1, hold: null },
    { id: 3, name: 'Cy', planName: 'Kiste', status: 'active', fulfilment: 'delivery', nextBoxAt: '2026-12-25', pausedUntil: null, boxesDelivered: 1, hold: { reason: 'address_unconfirmed', packingDate: '2026-12-25' } },
  ],
}

/** The manage page of one business; `special` answers a request first when it wants to. */
async function manage(type: string, special: (url: string, init?: RequestInit) => Response | undefined | Promise<Response> = () => undefined) {
  const account = signedIn({ permissions: type === 'farm' ? ['shares.manage'] : [], businesses: [{ ...place, type }] })
  const calls = answers((url, init) => special(url, init)
    ?? (url === '/api/me'
      ? Response.json({ data: account })
      : url === '/api/manage/hof'
        ? Response.json({ data: manageData(type) })
        : url === '/api/manage/hof/shares' ? Response.json({ data: season }) : undefined))
  await page('manage.stx')
  await until(() => shown(/^Ordering options$/), 'the page')
  return calls
}

const nameField = () => all('#farm-season form input')[0]
const priceField = () => all('#farm-season form input')[1]

describe('the farm season', () => {
  test('keeps what was typed until the server has made the plan', async () => {
    let answer = (): Response | Promise<Response> => down()
    const calls = await manage('farm', (url, init) => init?.method === 'POST' && url.endsWith('/shares/plans') ? answer() : undefined)
    await until(() => shown(/New share box/), 'the season')
    press(/New share box/)
    await settle()

    // Nothing is sent for an empty name or a price the server refuses, and each field says why.
    type(priceField(), '0.50')
    press(/Save share box/)
    await settle()
    expect(calls.filter(call => call.method === 'POST')).toEqual([])
    expect(document.querySelector('[id="farm-plan-name-error"]')!.textContent).toContain('Give the box a name.')
    expect(document.querySelector('[id="farm-plan-price-error"]')!.textContent).toContain('Enter a price from')
    expect(nameField()!.getAttribute('aria-invalid')).toBe('true')

    type(nameField(), 'Spring box')
    type(priceField(), '32,50')
    press(/^Mon$/)
    press(/Every 2 weeks/)
    await settle()
    expect(button(/^Mon$/).getAttribute('aria-pressed')).toBe('true')
    expect(button(/^Wed$/).getAttribute('aria-pressed')).toBe('false')
    expect(button(/Every 2 weeks/).getAttribute('aria-pressed')).toBe('true')
    press(/Save share box/)
    await until(() => shown(/Could not create the share box plan/), 'the refusal')
    expect((nameField() as HTMLInputElement).value).toBe('Spring box')

    // A lost connection is the same: said, and nothing thrown away.
    answer = () => Promise.reject(new TypeError('offline'))
    press(/Save share box/)
    await settle(120)
    expect(shown(/Could not create the share box plan/)).toBe(true)
    expect((nameField() as HTMLInputElement).value).toBe('Spring box')

    answer = () => Response.json({ data: season })
    press(/Save share box/)
    await until(() => shown(/Share box plan created/), 'the plan')
    await until(() => !nameField(), 'the form to close')
    expect(calls.filter(call => call.method === 'POST').at(-1)!.body).toMatchObject({ name: 'Spring box', priceCents: 3250, dayOfWeek: 1, cadence: 'biweekly' })
    press(/New share box/)
    await settle()
    expect((nameField() as HTMLInputElement).value).toBe('')
  })

  test('writes days and dates in words, and says why a box is held', async () => {
    await manage('farm')
    await until(() => shown(/Ada/), 'the members')
    const text = all('#farm-season').map(node => node.textContent).join(' ')
    expect(text).toContain('Packs Fri')
    expect(text).toContain('Dec 25')
    expect(text).toContain('Paused until Jan 2')
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(text).toContain('Waiting for address confirmation')
    // The farm cannot put a member's address right in its own ordering options.
    expect(all('#farm-season a')).toHaveLength(0)
  })

  test('says a season could not be read, and reads it again', async () => {
    let up = false
    await manage('farm', url => url === '/api/manage/hof/shares' && !up ? down() : undefined)
    await until(() => shown(/Your farm season could not be loaded/), 'the failure')
    up = true
    all('.storefront-empty button').find(each => each.closest('.storefront-empty')!.textContent!.includes('farm season'))!.click()
    await until(() => shown(/Ada/), 'the season')
    expect(shown(/Your farm season could not be loaded/)).toBe(false)
  })
})

describe('a switch whose request is lost', () => {
  const offline = (path: string) => (url: string, init?: RequestInit) => init?.method === 'POST' && url.includes(path) ? Promise.reject(new TypeError('offline')) : undefined

  test('says so for how people order', async () => {
    await manage('restaurant', offline('/fulfilment'))
    press(/^Pickup$/)
    await until(() => shown(/Could not change how people order/), 'the failure')
    expect(button(/^Pickup$/).disabled).toBe(false)
  })

  test('says so for a farm plan', async () => {
    await manage('farm', offline('/shares/plans/1'))
    await until(() => shown(/Close to new members/), 'the plan')
    press(/Close to new members/)
    await until(() => shown(/Could not update the share box plan/), 'the failure')
  })

  test('says so for a home kitchen', async () => {
    await manage('home_kitchen', url => /\/(?:hours|profile)$/.test(url) ? Promise.reject(new TypeError('offline')) : undefined)
    press(/^30 min/)
    await until(() => shown(/Could not save the kitchen settings/), 'the failure')
    press(/^Mon/)
    await until(() => shown(/Could not update the cooking day/), 'the other failure')
    expect(words()).not.toContain('Cooking day opened.')
  })
})

describe('the way back after signing in', () => {
  const accountLink = () => all('main a').map(link => link.getAttribute('href')).find(href => href?.includes('/account'))

  test('an operator screen asks for the sign-in and leads back to itself', async () => {
    answers(() => undefined)
    await page('kitchen.stx', '/de/kitchen?business=hof')
    await until(() => Boolean(accountLink()?.includes('next')), 'the link')
    expect(accountLink()).toBe(`/de/account?next=${encodeURIComponent('/de/kitchen?business=hof')}`)
  })

  test('a tracking page sends a visitor back, and somebody signed in to their account', async () => {
    answers(() => undefined)
    await render('<main><SignInLink label="Rewards" unlessSignedIn="true" /></main>')
    await until(() => Boolean(accountLink()?.includes('?next=')), 'the link')
  })

  test('somebody signed in goes to the account and stays there', async () => {
    const account = signedIn()
    answers(url => url === '/api/me' ? Response.json({ data: account }) : undefined)
    await render('<main><SignInLink label="Rewards" unlessSignedIn="true" /></main>')
    await until(() => accountLink() === '/account', 'the plain link')
  })
})
