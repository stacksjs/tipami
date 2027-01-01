import { describe, expect, test } from 'bun:test'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/**
 * Plain-language operator workflows built so non-technical restaurant owners and
 * staff can find their workspace immediately and finish daily tasks in 1 tap.
 */

refreshDatabase()
const { all, answers, button, page, press, render, settle, shown, signedIn, type, until, words } = await templatePage()

const restaurant = { id: 9, slug: 'bella-roma', name: 'Bella Roma', type: 'restaurant', city: 'Austin', offersDineIn: true, role: 'owner' }
const emptyHours = [1, 2, 3, 4, 5, 6, 0].map(dayOfWeek => ({
  dayOfWeek,
  isClosed: true,
  recorded: false,
  revision: `rev-${dayOfWeek}`,
  intervals: [],
  lastIntervals: [],
}))
const openHours = [1, 2, 3, 4, 5, 6, 0].map(dayOfWeek => ({
  dayOfWeek,
  isClosed: dayOfWeek === 0,
  recorded: true,
  revision: `rev-${dayOfWeek}`,
  intervals: dayOfWeek === 0 ? [] : [{ opensAt: 660, closesAt: 1320 }],
  lastIntervals: [],
}))

describe('workspace hub on account and header', () => {
  test('surfaces the operator workspace above personal dining sections and in the header', async () => {
    const account = signedIn({
      businesses: [restaurant],
      surfaces: [
        { key: 'kitchen', href: '/kitchen?business=bella-roma', businessSlug: 'bella-roma' },
        { key: 'manage', href: '/manage?business=bella-roma', businessSlug: 'bella-roma' },
      ],
    })
    answers((url) => {
      if (url === '/api/account')
        return Response.json({ data: { user: account.user, providers: [], carries: { saved: 0, orders: 0, reviews: 0, shares: 0 } } })
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/profile')
        return Response.json({ data: { handle: 'bella', dietaryTags: [], allergenExclusions: [], favoriteCuisines: [] } })
      return undefined
    })

    await page('account.stx')
    await until(() => Boolean(document.querySelector('[data-testid="account-workspace-hub"]')), 'workspace hub')
    await until(() => Boolean(document.querySelector('[data-testid="header-workspace-link"]')), 'header workspace shortcut')

    const hub = document.querySelector('[data-testid="account-workspace-hub"]')!
    expect(hub.textContent).toContain('See incoming orders and tap when food is ready.')
    expect(hub.textContent).toContain('Turn off sold-out dishes, edit prices, hours, and tables.')

    const personalHeading = all('main h2').find(node => node.textContent?.includes('Your personal dining account'))
    expect(personalHeading).toBeDefined()
    expect(Boolean(hub.compareDocumentPosition(personalHeading!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    const headerLink = document.querySelector<HTMLAnchorElement>('[data-testid="header-workspace-link"]')!
    expect(headerLink.getAttribute('href')).toBe('/kitchen?business=bella-roma')
    expect(headerLink.textContent).toContain('Kitchen')
  })
})

describe('kitchen board simplicity', () => {
  test('filters active orders by stage, labels sound state, and links straight to sold-out menu', async () => {
    const account = signedIn({ businesses: [restaurant], permissions: ['business.manage'] })
    const board = {
      business: { id: 9, slug: 'bella-roma', name: 'Bella Roma', currency: 'usd', timeZone: 'America/Chicago', isHomeKitchen: false, isFarm: false },
      today: { orders: 3, grossCents: 6400, netCents: 6200 },
      active: [
        { id: 101, status: 'PENDING', orderType: 'PICKUP', minutesAgo: 3, totalCents: 1800, items: [{ id: 1, name: 'Margherita', quantity: 1, modifiers: [] }] },
        { id: 102, status: 'PROCESSING', orderType: 'DELIVERY', minutesAgo: 9, totalCents: 2400, items: [{ id: 2, name: 'Lasagna', quantity: 1, modifiers: [] }] },
        { id: 103, status: 'SHIPPED', orderType: 'PICKUP', minutesAgo: 15, totalCents: 2200, items: [{ id: 3, name: 'Tiramisu', quantity: 1, modifiers: [] }] },
      ],
      completed: [],
    }
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/merchant/bella-roma/board')
        return Response.json({ data: board })
      if (url === '/api/merchant/bella-roma/kitchen-status')
        return Response.json({ data: { basePrepMinutes: 20, busyPrepBumpMinutes: 10, effectivePrepMinutes: 30, ordersPaused: false, ordersPausedUntil: null, printerHost: '', printerPort: 9100 } })
      if (url === '/api/businesses/bella-roma/reviews')
        return Response.json({ data: { reviews: [] } })
      return undefined
    })

    await page('kitchen.stx', '/kitchen?business=bella-roma')
    await until(() => Boolean(document.querySelector('[data-testid="kitchen-stage-filters"]')), 'stage filters')

    expect(document.querySelector('[data-testid="kitchen-sound"]')?.textContent).toContain('Sound: Off')
    expect(document.querySelector('[data-testid="kitchen-sold-out-shortcut"]')?.getAttribute('href')).toBe('/manage?business=bella-roma#manage-menu')
    await until(() => Boolean(document.querySelector('[data-testid="kitchen-busy-summary"]')?.textContent?.includes('30 min')), 'plain wait summary')

    expect(all('article[data-order-id]').length).toBe(3)
    press(/^New \(1\)$/)
    await settle()
    expect(all('article[data-order-id]').map(node => node.getAttribute('data-order-id'))).toEqual(['101'])
    press(/^Cooking \(1\)$/)
    await settle()
    expect(all('article[data-order-id]').map(node => node.getAttribute('data-order-id'))).toEqual(['102'])
    press(/^Ready \(1\)$/)
    await settle()
    expect(all('article[data-order-id]').map(node => node.getAttribute('data-order-id'))).toEqual(['103'])
  })
})

describe('manage screen simplicity', () => {
  test('shows setup checklist until menu and hours exist, filters dishes, saves price on Enter, copies hours to Mon-Fri, and fills promo templates', async () => {
    const account = signedIn({ businesses: [restaurant] })
    const items = [
      { id: 11, name: 'Margherita Pizza', section: 'Pizza', priceCents: 1450, isAvailable: true, archived: false },
      { id: 12, name: 'Truffle Pasta', section: 'Pasta', priceCents: 1850, isAvailable: false, archived: false },
    ]
    const calls = answers((url, init) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/manage/bella-roma') {
        return Response.json({
          data: {
            business: { id: 9, slug: 'bella-roma', name: 'Bella Roma', type: 'restaurant', city: 'Austin', addressPrivate: false, currency: 'usd', offersDelivery: true, offersPickup: true, offersDineIn: false, selfDelivery: false, prepTimeMinutes: 20, deliveryRadiusMeters: 5000, ordersPaused: false, ordersPausedUntil: null },
            items,
            hours: emptyHours,
            counts: { tables: 0, unavailable: 1, openOrders: 0 },
          },
        })
      }
      if (url === '/api/manage/bella-roma/promos')
        return Response.json({ data: [] })
      if (init?.method === 'POST' && url === '/api/manage/bella-roma/items/11')
        return Response.json({ data: { item: { ...items[0], priceCents: 1600 } } })
      if (init?.method === 'POST' && url === '/api/manage/bella-roma/hours') {
        const body = JSON.parse(String(init.body || '{}'))
        return Response.json({ data: { day: { dayOfWeek: body.dayOfWeek, isClosed: body.isClosed, recorded: true, revision: `saved-${body.dayOfWeek}`, intervals: body.intervals, lastIntervals: [] } } })
      }
      return undefined
    })

    await page('manage.stx', '/manage?business=bella-roma')
    await until(() => Boolean(document.querySelector('[data-testid="manage-menu-controls"]')), 'menu controls')

    // Checklist is shown because opening hours are not yet set.
    expect(Boolean(document.querySelector('[data-testid="merchant-setup-checklist"]'))).toBe(true)

    // Filter dishes by sold-out state and by search query.
    press(/^Sold out \(1\)$/)
    await settle()
    expect(words()).toContain('Truffle Pasta')
    expect(all('section[aria-labelledby="manage-menu"] .space-y-2 > div')).toHaveLength(1)

    press(/^All dishes \(2\)$/)
    await settle()
    const search = document.querySelector<HTMLInputElement>('[data-testid="manage-menu-controls"] input[type="search"]')!
    type(search, 'margh')
    await settle()
    expect(all('section[aria-labelledby="manage-menu"] .space-y-2 > div')).toHaveLength(1)

    // Pressing Enter in the price field saves the item right away.
    const priceInput = document.querySelector<HTMLInputElement>('section[aria-labelledby="manage-menu"] .space-y-2 input')!
    type(priceInput, '16.00')
    priceInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await until(() => calls.some(call => call.method === 'POST' && call.url === '/api/manage/bella-roma/items/11'), 'price saved on Enter')

    // Copy Monday's hours to Monday through Friday in one click.
    const monday = document.querySelector<HTMLDetailsElement>('details[data-hours-day="1"]')!
    monday.open = true
    const closedBox = monday.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    closedBox.checked = false
    closedBox.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    const [opens, closes] = Array.from(monday.querySelectorAll<HTMLInputElement>('input[type="time"]'))
    type(opens!, '11:00')
    type(closes!, '22:00')
    await settle()
    const copyWeekdays = Array.from(monday.querySelectorAll('button')).find(btn => /Copy to Mon-Fri/.test(btn.textContent ?? ''))!
    copyWeekdays.click()
    await until(() => Boolean(document.querySelector('[data-testid="hours-copy-notice"]')?.textContent?.includes('Monday through Friday')), 'copied to weekdays')
    const copiedDays = calls.filter(call => call.method === 'POST' && call.url === '/api/manage/bella-roma/hours').map(call => (call.body as { dayOfWeek: number }).dayOfWeek)
    expect(copiedDays).toEqual([1, 2, 3, 4, 5])

    // 1-tap promo template populates the form cleanly.
    press(/10% off \(WELCOME10\)/)
    await settle()
    expect((document.querySelector<HTMLInputElement>('[id$="promo-new-code"], [id^="promo-new-code"]'))?.value).toBe('WELCOME10')
    expect((document.querySelector<HTMLInputElement>('[id$="promo-new-value"], [id^="promo-new-value"]'))?.value).toBe('10')
  })

  test('hides setup checklist automatically once menu, hours, and ordering options are configured', async () => {
    const account = signedIn({ businesses: [restaurant] })
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/manage/bella-roma') {
        return Response.json({
          data: {
            business: { id: 9, slug: 'bella-roma', name: 'Bella Roma', type: 'restaurant', city: 'Austin', addressPrivate: false, currency: 'usd', offersDelivery: true, offersPickup: true, offersDineIn: false, selfDelivery: false, prepTimeMinutes: 20, deliveryRadiusMeters: 5000, ordersPaused: false, ordersPausedUntil: null },
            items: [{ id: 11, name: 'Margherita Pizza', section: 'Pizza', priceCents: 1450, isAvailable: true, archived: false }],
            hours: openHours,
            counts: { tables: 0, unavailable: 0, openOrders: 0 },
          },
        })
      }
      return undefined
    })

    await page('manage.stx', '/manage?business=bella-roma')
    await until(() => shown(/^Ordering options$/), 'manage page ready')
    expect(document.querySelector('[data-testid="merchant-setup-checklist"]')).toBeNull()
  })
})

describe('menu item and options 1-tap presets', () => {
  test('defaults prep time to 15 min on new dishes and supports 1-tap prep presets', async () => {
    answers((url) => {
      if (url === '/api/manage/bella-roma/item-editor')
        return Response.json({ data: { business: { slug: 'bella-roma', name: 'Bella Roma', currency: 'usd' }, sections: [], item: null } })
      return undefined
    })

    await page('menu-item.stx', '/menu-item?business=bella-roma')
    await until(() => Boolean(document.querySelector('[data-testid="menu-item-prep-presets"]')), 'prep presets')
    const prepInput = Array.from(document.querySelectorAll<HTMLInputElement>('form input[type="number"]'))[1]!
    expect(prepInput.value).toBe('15')
    press(/^20 min$/)
    await settle()
    expect(prepInput.value).toBe('20')
    expect(button(/^20 min$/).getAttribute('aria-pressed')).toBe('true')
  })

  test('adds starter option groups in 1 tap and explains selection rules in plain English', async () => {
    answers((url) => {
      if (url === '/api/manage/bella-roma/items/11/options')
        return Response.json({ data: { item: { id: 11, name: 'Margherita Pizza', price: 1450 }, currency: 'usd', revision: 'r1', groups: [] } })
      return undefined
    })

    await page('menu-options.stx', '/menu-options?business=bella-roma&item=11')
    await until(() => Boolean(document.querySelector('[data-testid="option-group-templates"]')), 'option templates')

    press(/\+ Size \(Small \/ Medium \/ Large\)/)
    await settle()
    expect(words()).toContain('Customer must pick 1 choice.')
    expect(words()).toContain('Small')
    expect(words()).toContain('Medium')
    expect(words()).toContain('Large')

    press(/Optional add-ons/)
    await settle()
    expect(words()).toContain('Optional: customer can pick up to 5 choices.')
  })
})

describe('round 2 simple operator flows', () => {
  test('serving hours offers 1-tap meal presets, weekday/daily copy, and always-available reset', async () => {
    answers((url) => {
      if (url === '/api/manage/bella-roma/menu-availability') {
        return Response.json({
          data: {
            business: { slug: 'bella-roma', name: 'Bella Roma' },
            targets: [{ scope: 'section', id: 4, name: 'Lunch Specials', revision: 'rev-1', windows: [] }],
          },
        })
      }
      return undefined
    })

    await page('menu-availability.stx', '/menu-availability?business=bella-roma&scope=section&target=4')
    await until(() => Boolean(document.querySelector('[data-testid="menu-availability-presets"]')), 'availability presets')
    expect(words()).toContain('Always shown whenever your restaurant is open.')

    press(/Lunch Mon-Fri \(11:00-15:00\)/)
    await settle()
    expect(all('form fieldset fieldset').length).toBe(5)
    expect(words()).toContain('Only shown during the 5 time windows below.')

    const copyEveryDay = all('button').find(btn => /Copy to every day/.test(btn.textContent ?? ''))!
    copyEveryDay.click()
    await settle()
    expect(all('form fieldset fieldset').length).toBe(7)

    press(/^Always available$/)
    await settle()
    expect(all('form fieldset fieldset').length).toBe(0)
    expect(words()).toContain('Always shown whenever your restaurant is open.')
  })

  test('rescue bags provides 1-tap starter templates, pickup window chips, and live savings preview', async () => {
    answers(() => Response.json({ data: [] }))
    await render('<main><OwnerRescueBags slug="bella-roma" currency="usd" :ui="{ rescueCreateTitle: \'Publish bag\', rescueCreateBtn: \'Publish\', redeemCodeBtn: \'Collect\', bagTitle: \'Title\', quantity: \'Qty\', originalValue: \'Original\', rescuePrice: \'Rescue\', pickupFrom: \'From\', pickupUntil: \'Until\', bagContents: \'Contents\', repeatDaily: \'Repeat daily\', bagFailed: \'Failed\', pickupFailed: \'Failed\', bagLeft: \'\', pickupWindow: \'\', duplicate: \'Duplicate\' }" /></main>')
    await until(() => Boolean(document.querySelector('[data-testid="rescue-bag-templates"]')), 'rescue templates')

    press(/Evening surprise bag/)
    await settle()
    const createForm = all('main form')[1]!
    const titleInput = createForm.querySelector('input') as HTMLInputElement
    expect(titleInput.value).toBe('Evening Surprise Bag')
    expect(document.querySelector('[data-testid="rescue-savings-preview"]')?.textContent).toContain('67%')

    press(/^14:00-15:30$/)
    await settle()
    const timeInputs = Array.from(createForm.querySelectorAll<HTMLInputElement>('input[type="time"]'))
    expect(timeInputs.map(input => input.value)).toEqual(['14:00', '15:30'])
  })

  test('table reservations offers 1-tap Today/Tomorrow pills and shows booking and guest totals', async () => {
    const calls = answers((url) => {
      if (url.startsWith('/api/merchant/bella-roma/reservations')) {
        return Response.json({
          data: {
            accepting: true,
            today: '2026-06-10',
            nextCursor: '',
            reservations: [
              { uuid: 'r1', guestName: 'Sam', partySize: 4, reservedDate: '2026-06-10', timeLabel: '19:00', confirmationCode: 'A1B2', status: 'confirmed' },
              { uuid: 'r2', guestName: 'Mina', partySize: 2, reservedDate: '2026-06-10', timeLabel: '20:00', confirmationCode: 'C3D4', status: 'confirmed' },
            ],
          },
        })
      }
      return undefined
    })

    await render('<main><MerchantReservations slug="bella-roma" /></main>')
    await until(() => Boolean(document.querySelector('[data-testid="reservations-summary"]')), 'reservation summary')
    expect(document.querySelector('[data-testid="reservations-summary"]')?.textContent).toContain('2 bookings · 6 guests')

    press(/^Today$/)
    await until(() => calls.some(call => call.url.includes('date=2026-06-10')), 'today query')
    press(/^Tomorrow$/)
    await until(() => calls.some(call => call.url.includes('date=2026-06-11')), 'tomorrow query')
    press(/^All upcoming$/)
    await settle()
    expect(button(/^All upcoming$/).getAttribute('aria-pressed')).toBe('true')
  })

  test('earnings statement links back to kitchen, manage, and payout settings with plain balance hints', async () => {
    const account = signedIn({
      businesses: [restaurant],
      surfaces: [{ key: 'earnings', href: '/earnings?party=business:9', businessSlug: 'bella-roma' }],
    })
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url.startsWith('/api/money/business/9')) {
        return Response.json({
          data: {
            party: { partyType: 'business', partyId: 9, name: 'Bella Roma' },
            currency: 'usd',
            currencies: ['usd'],
            byKind: { order_net: 12500 },
            paidOutCents: 8000,
            outstandingCents: 4500,
            pendingCents: 0,
            lines: [],
          },
        })
      }
      return undefined
    })

    await page('earnings.stx', '/earnings?party=business:9')
    await until(() => Boolean(document.querySelector('[data-testid="earnings-workspace-nav"]')), 'earnings nav')
    const nav = document.querySelector('[data-testid="earnings-workspace-nav"]')!
    expect(nav.querySelector('a[href="/kitchen?business=bella-roma"]')).not.toBeNull()
    expect(nav.querySelector('a[href="/manage?business=bella-roma"]')).not.toBeNull()
    expect(nav.querySelector('a[href="/manage?business=bella-roma#stripe-connect"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="earnings-print-button"]')).not.toBeNull()
    expect(words()).toContain('Total your place earned from completed orders.')
    expect(words()).toContain('Balance still waiting to be paid out.')
  })

  test('kitchen board displays live auto-update badge, toggles large text mode, and prints single tickets', async () => {
    const account = signedIn({ businesses: [restaurant] })
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/merchant/bella-roma/board') {
        return Response.json({
          data: {
            business: { id: 9, slug: 'bella-roma', name: 'Bella Roma', currency: 'usd', timeZone: 'America/Chicago', isHomeKitchen: false, isFarm: false },
            today: { orders: 1, grossCents: 1800, netCents: 1700 },
            active: [
              { id: 204, status: 'PENDING', orderType: 'PICKUP', minutesAgo: 2, totalCents: 1800, note: 'No basil', items: [{ id: 1, name: 'Margherita', quantity: 2, modifiers: ['Large'] }] },
            ],
            completed: [],
          },
        })
      }
      if (url === '/api/merchant/bella-roma/kitchen-status')
        return Response.json({ data: { basePrepMinutes: 20, busyPrepBumpMinutes: 0, effectivePrepMinutes: 20, ordersPaused: false, ordersPausedUntil: null, printerHost: '', printerPort: 9100 } })
      if (url === '/api/businesses/bella-roma/reviews')
        return Response.json({ data: { reviews: [] } })
      return undefined
    })

    await page('kitchen.stx', '/kitchen?business=bella-roma')
    await until(() => Boolean(document.querySelector('[data-testid="kitchen-live-status"]')), 'live status pill')
    expect(document.querySelector('[data-testid="kitchen-live-status"]')?.textContent).toContain('Live · auto-updates')

    const largeBtn = document.querySelector<HTMLButtonElement>('[data-testid="kitchen-large-text"]')!
    expect(largeBtn.getAttribute('aria-pressed')).toBe('false')
    largeBtn.click()
    await settle()
    expect(largeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem('tipami.kitchen.largeText')).toBe('1')

    const printBtn = document.querySelector<HTMLButtonElement>('[data-testid="kitchen-print-ticket"]')!
    expect(printBtn).not.toBeNull()
    expect(() => printBtn.click()).not.toThrow()
  })

  test('signed-out account screen reassures restaurant owners and staff where to sign in', async () => {
    answers((url) => {
      if (url === '/api/account')
        return Response.json({ data: { user: null, providers: [], carries: { saved: 0, orders: 0, reviews: 0, shares: 0 } } })
      return undefined
    })

    await page('account.stx')
    await until(() => Boolean(document.querySelector('[data-testid="account-staff-hint"]')), 'staff sign-in hint')
    expect(document.querySelector('[data-testid="account-staff-hint"]')?.textContent).toContain('Kitchen Board')
  })
})
