import { describe, expect, test } from 'bun:test'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/**
 * The screens a business and a courier work on: what is sent when something
 * is switched, and what is said when it could not be.
 */

refreshDatabase()
const { all, answers, button, down, page, press, render, settle, shown, signedIn, toasts, type, until, words } = await templatePage()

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

describe('the courier console', () => {
  const courier = { user: { id: 1, name: 'Ada', email: 'ada@example.test' }, roles: ['courier'], permissions: [], courier: { id: 7, name: 'Ada' }, surfaces: [], businesses: [] }
  const consoleData = { courier: { id: 7, name: 'Ada', status: 'offline', vehicle: '', vehicleType: 'bicycle', vehicleModel: '' }, offer: null, current: null, remaining: [], earnings: { deliveries: 0, amounts: [] } }

  test('a console that could not be read is not a courier who does not exist', async () => {
    signedIn()
    let up = false
    answers(url => url === '/api/me' ? Response.json({ data: courier }) : url.endsWith('/console') ? up ? Response.json({ data: consoleData }) : down() : undefined)
    await page('courier.stx')
    await until(() => shown(/The courier console could not be loaded/), 'the failure')
    expect(words()).not.toContain('No such courier.')
    up = true
    press(/Try again/)
    await until(() => shown(/^\s*Go online/), 'the console')
    expect(shown(/The courier console could not be loaded/)).toBe(false)
  })

  test('says so when going online is lost', async () => {
    signedIn()
    answers((url, init) => init?.method === 'POST'
      ? Promise.reject(new TypeError('offline'))
      : url === '/api/me' ? Response.json({ data: courier }) : url.endsWith('/console') ? Response.json({ data: consoleData }) : undefined)
    await page('courier.stx')
    await until(() => shown(/^\s*Go online/), 'the console')
    press(/Go online/)
    await until(() => shown(/Could not change your shift/), 'the failure')
    expect(button(/Go online/).disabled).toBe(false)
  })
})

describe('the owner tools', () => {
  const bag = { id: 1, title: 'Evening bread', description: '', originalPriceCents: 1800, rescuePriceCents: 590, currency: 'usd', quantityTotal: 5, quantityRemaining: 5, pickupStart: '19:30', pickupEnd: '21:00', isRecurring: false }
  const bags = '<main><OwnerRescueBags slug="nonna" currency="usd" :ui="{ rescueCreateBtn: \'Publish\', redeemCodeBtn: \'Collect\', bagFailed: \'Bag not published\', pickupFailed: \'Code not checked\', bagLeft: \'\', pickupWindow: \'\', duplicate: \'Duplicate\' }" /></main>'

  test('bags that could not be read are not "none"', async () => {
    let up = false
    answers(url => up ? Response.json({ data: url.includes('reservations') ? [] : [bag] }) : down())
    await render(bags)
    await until(() => shown(/The rescue bags could not be loaded/), 'the failure')
    expect(shown(/No rescue bags listed yet/)).toBe(false)
    up = true
    press(/Try again/)
    await until(() => words().includes('Evening bread'), 'the bag')
    expect(shown(/The rescue bags could not be loaded/)).toBe(false)
  })

  test('a bag and a pickup code whose request is lost say so', async () => {
    answers((_url, init) => init?.method === 'POST' ? Promise.reject(new TypeError('offline')) : Response.json({ data: [] }))
    await render(bags)
    await until(() => shown(/No rescue bags listed yet/), 'the empty list')
    type(all('main form input')[0], 'AB12')
    await settle()
    press(/^Collect$/)
    await until(() => toasts.includes('Code not checked'), 'the toast')
    type(all('main form')[1]!.querySelector('input'), 'Bread')
    await settle()
    press(/^Publish$/)
    await until(() => toasts.includes('Bag not published'), 'the other toast')
    expect(button(/^Publish$/).disabled).toBe(false)
  })

  test('referrals that could not be read say so, and a lost invitation keeps the name', async () => {
    let up = false
    answers((_url, init) => init?.method === 'POST'
      ? Promise.reject(new TypeError('offline'))
      : up ? Response.json({ data: { shareCode: 'NONNA-1', totalEarnedCents: 0, qualifiedCount: 0, currency: 'usd', referrals: [] } }) : down())
    await render('<main><OwnerReferrals slug="nonna" currency="usd" :ui="{ inviteFailed: \'Not recorded\', refInviteBtn: \'Invite\', refCodeLabel: \'Code\', refCopy: \'Copy\', refEarned: \'Earned\', qualifiedCount: \'\', refTitle: \'Name\' }" /></main>')
    await until(() => shown(/Your referrals could not be loaded/), 'the failure')
    up = true
    press(/^Try again$/)
    await until(() => words().includes('NONNA-1'), 'the code')
    const field = all('main form input')[0] as HTMLInputElement
    type(field, 'Trattoria Uno')
    await settle()
    press(/^Invite$/)
    await until(() => toasts.includes('Not recorded'), 'the toast')
    expect(field.value).toBe('Trattoria Uno')
  })

  test('a printer and a waitlist that could not be read cannot be overwritten', async () => {
    let up = false
    const calls = answers((url, init) => {
      if (init?.method === 'POST')
        return Response.json({ data: {} })
      if (url.endsWith('/waitlist'))
        return up ? Response.json({ data: { acceptsWaitlist: true, entries: [] } }) : down()
      if (url.endsWith('/kitchen-status'))
        return up ? Response.json({ data: { printerHost: '10.0.0.9', printerPort: 9100 } }) : down()
      return down()
    })
    await render('<main><MerchantGrowthTools slug="nonna" currency="usd" /></main>')
    await until(() => shown(/The saved printer could not be loaded/) && shown(/The waitlist could not be loaded/) && shown(/Your photos could not be loaded/) && shown(/The last 30 days could not be loaded/), 'the failures')
    expect(button(/Save printer/).disabled).toBe(true)
    press(/Save printer/)
    expect(all('button[aria-label="Live walk-in waitlist"]')).toHaveLength(0)
    expect(calls.filter(call => call.method === 'POST')).toEqual([])

    up = true
    for (const retry of all('main [role="alert"] button'))
      retry.click()
    await until(() => !button(/Save printer/).disabled, 'the printer')
    await until(() => all('button[aria-label="Live walk-in waitlist"]').length === 1, 'the waitlist')
    press(/Save printer/)
    await until(() => shown(/Kitchen printer saved/), 'the save')
    expect(calls.filter(call => call.method === 'POST').map(call => call.body)).toEqual([{ host: '10.0.0.9', port: 9100 }])
  })
})
