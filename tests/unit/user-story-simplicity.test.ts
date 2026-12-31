import { describe, expect, test } from 'bun:test'
import { createTableSession } from '../../resources/functions/table-session'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/**
 * End-to-end UX simplicity coverage across all user stories:
 * diners (tracking, orders, saved, farm shares, dine-in table split),
 * couriers, home cooks, local farmers, and kitchen staff.
 */

refreshDatabase()
const { all, answers, button, page, press, render, settle, signedIn, until, words } = await templatePage()

describe('diner tracking and support simplicity', () => {
  test('shows visible stage labels, share tracking button, and kitchen quick messages', async () => {
    answers((url) => {
      if (url === '/api/orders/track/live-code') {
        return Response.json({
          data: {
            id: 55,
            status: 'PROCESSING',
            orderType: 'DINE_IN',
            currency: 'usd',
            totalCents: 2400,
            timeZone: 'America/Chicago',
            business: { id: 1, name: 'Bella Roma', slug: 'bella-roma', address: '123 Main St' },
            handoff: { mine: true, photos: { instruction: [] } },
            items: [{ rowKey: '1', id: 1, name: 'Margherita Pizza', quantity: 1, modifiers: [] }],
          },
        })
      }
      if (url === '/api/orders/live-code/kitchen-messages')
        return Response.json({ data: { open: true, messages: [] } })
      if (url === '/api/orders/live-code/issues')
        return Response.json({ data: [], canReport: false, reorderOrderId: null, reportableItems: [] })
      return undefined
    })

    await page('track.stx', '/track?code=live-code')
    await until(() => Boolean(document.querySelector('[data-testid="tracking-stage-labels"]')), 'stage labels')
    expect(document.querySelectorAll('[data-testid="tracking-stage-labels"] span').length).toBeGreaterThanOrEqual(3)
    expect(document.querySelector('[data-testid="tracking-share-link"]')).not.toBeNull()

    await until(() => Boolean(document.querySelector('[data-testid="track-kitchen-quick-messages"]')), 'kitchen quick messages')
    press(/Sauce on the side please/)
    await settle()
    const kitchenInput = document.querySelector<HTMLInputElement>('[id$="order-help"] input[type="text"], #order-help input[type="text"]')!
    expect(kitchenInput.value).toBe('Sauce on the side please')
  })
})

describe('diner orders, saved places, and farm shares', () => {
  test('shows live filter tab counts on orders and rescue pickup copy button', async () => {
    answers((url) => {
      if (url.startsWith('/api/orders/mine')) {
        return Response.json({
          data: [
            { id: 1, status: 'PROCESSING', orderType: 'DELIVERY', businessName: 'Bella Roma', businessSlug: 'bella-roma', totalCents: 1800, currency: 'usd', itemCount: 1, items: ['Pasta'], timeZone: 'UTC', placedAt: '2026-06-10T18:00:00Z', canReorder: false, canPay: false, canQuickRate: false },
            { id: 2, status: 'DELIVERED', orderType: 'PICKUP', businessName: 'Cafe Sol', businessSlug: 'cafe-sol', totalCents: 900, currency: 'usd', itemCount: 1, items: ['Latte'], timeZone: 'UTC', placedAt: '2026-06-09T10:00:00Z', canReorder: true, canPay: false, canQuickRate: false },
          ],
          surplusReservations: [
            { id: 9, title: 'Evening Bag', businessName: 'Bella Roma', businessSlug: 'bella-roma', quantity: 1, totalCents: 590, currency: 'usd', pickupStart: '19:30', pickupEnd: '21:00', pickupCode: 'RESCUE9', collectedAt: null },
          ],
        })
      }
      if (url === '/api/reservations/mine')
        return Response.json({ data: [] })
      return undefined
    })

    await page('orders.stx')
    await until(() => Boolean(document.querySelector('[data-testid="rescue-copy-code"]')), 'rescue copy code')
    expect(words()).toMatch(/All\s*\(\s*3\s*\)/)
    expect(words()).toMatch(/Active\s*\(\s*1\s*\)/)
    expect(words()).toMatch(/Past\s*\(\s*1\s*\)/)
    expect(words()).toMatch(/Rescue bags\s*\(\s*1\s*\)/)
  })

  test('filters saved places to orderable partners and offers 1-tap list ideas', async () => {
    const account = signedIn()
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/saved') {
        return Response.json({
          data: [
            { slug: 'bella-roma', name: 'Bella Roma', cuisine: 'Italian', type: 'restaurant', city: 'Austin', isPartner: true, ratingAverage: 4.8, ratingCount: 12 },
            { slug: 'old-diner', name: 'Old Diner', cuisine: 'Diner', type: 'restaurant', city: 'Austin', isPartner: false, ratingAverage: 0, ratingCount: 0 },
          ],
        })
      }
      if (url === '/api/lists/mine')
        return Response.json({ data: [] })
      return undefined
    })

    await page('saved.stx')
    await until(() => Boolean(document.querySelector('[data-testid="saved-partners-only"]')), 'orderable filter')
    expect(words()).toContain('Old Diner')

    press(/Can order online/)
    await settle()
    expect(words()).toContain('Bella Roma')
    expect(words()).not.toContain('Old Diner')

    press(/New list/)
    await until(() => Boolean(document.querySelector('[data-testid="saved-list-ideas"]')), 'list ideas')
    press(/^Date Night$/)
    await settle()
    expect(document.querySelector<HTMLInputElement>('form input[type="text"]')?.value).toBe('Date Night')
  })

  test('populates farm share pause date with 1-tap 1 week / 2 weeks / 1 month presets', async () => {
    answers((url) => {
      if (url === '/api/csa/mine') {
        return Response.json({
          data: [{
            id: 7,
            farmSlug: 'green-acres',
            farmName: 'Green Acres',
            planName: 'Weekly Box',
            priceCents: 3500,
            currency: 'usd',
            cadence: 'weekly',
            status: 'active',
            fulfilment: 'pickup',
            nextBoxAt: '2026-06-18',
            boxesDelivered: 3,
            boxesWaiting: 0,
            paidBoxPending: false,
          }],
        })
      }
      return undefined
    })

    await page('shares.stx')
    await until(() => Boolean(document.querySelector('[data-testid="shares-pause-presets"]')), 'pause presets')
    press(/^2 weeks$/)
    await settle()
    const dateInput = document.querySelector<HTMLInputElement>('[data-testid="shares-pause-presets"] input[type="date"]')!
    expect(dateInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

describe('dine-in table split, courier, home kitchen, farm, and sold-out helpers', () => {
  test('table split computes per-person preview across diner counts and tracks by-item progress', async () => {
    const makeSignal = <T>(initial: T) => {
      let value = initial
      const fn = (() => value) as { (): T, set: (next: T) => void }
      fn.set = (next: T) => { value = next }
      return fn
    }
    const table = createTableSession(makeSignal, () => {})
    table.session.set({
      business: { slug: 'bella-roma', name: 'Bella Roma', currency: 'usd' },
      table: { id: 1, label: '4', zone: 'Patio', seats: 4 },
      tab: { id: 10, status: 'open', totalCents: 4000, currency: 'usd' },
      rounds: [{
        orderId: 90,
        status: 'DELIVERED',
        totalCents: 4000,
        items: [
          { id: 1, name: 'Pizza', quantity: 1, modifiers: [] },
          { id: 2, name: 'Pasta', quantity: 1, modifiers: [] },
        ],
      }],
      bill: null,
      testCheckout: true,
      joinSecret: null,
    } as never)

    expect(table.eachSharePreview()).toContain('$20.00')
    table.changeDiners(4)
    expect(table.eachSharePreview()).toContain('$10.00')

    expect(table.assignedProgressLabel()).toBe('Assigned 0 of 2 items')
    table.assignItem(1, 1)
    expect(table.assignedProgressLabel()).toBe('Assigned 1 of 2 items')
    table.assignItem(2, 2)
    expect(table.assignedProgressLabel()).toBe('Assigned 2 of 2 items')
  })

  test('courier console offers 1-tap address copy and stop-problem reason chips', async () => {
    const account = signedIn({ courier: { id: 3, name: 'Sam' } })
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/courier/3/console') {
        return Response.json({
          data: {
            courier: { id: 3, name: 'Sam', status: 'available', vehicleType: 'bicycle', vehicleModel: '' },
            earnings: { deliveries: 2, amounts: [] },
            offer: null,
            current: {
              stopId: 77,
              orderId: 500,
              type: 'dropoff',
              status: 'in_progress',
              recipientName: 'Alex',
              address: '742 Evergreen Terrace',
              dropoffOption: 'door',
              distanceMeters: 400,
              navigationLinks: { apple: 'https://maps.apple.com', google: 'https://maps.google.com' },
            },
            remaining: [],
          },
        })
      }
      return undefined
    })

    await page('courier.stx')
    await until(() => Boolean(document.querySelector('[data-testid="courier-copy-address"]')), 'copy address button')

    press(/Can’t complete drop-off|Can't complete drop-off/)
    await until(() => Boolean(document.querySelector('[data-testid="courier-reason-chips"]')), 'reason chips')
    press(/No building or gate access/)
    await settle()
    expect(document.querySelector<HTMLTextAreaElement>('textarea[id$="stop-reason"], #stop-reason')?.value).toBe('No building or gate access')
  })

  test('kitchen sold-out dialog fills quick apology notes in 1 tap', async () => {
    answers(() => Response.json({ data: [{ id: 8, name: 'Penne Arrabbiata', priceCents: 1400 }] }))
    await render(`
      <script client>
        const line = state({ orderId: 12, itemId: 4, name: 'Lasagna' })
      </script>
      <main><KitchenSoldOut slug="bella-roma" currency="usd" :line="line()" /></main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="sold-out-quick-notes"]')), 'sold-out quick notes')
    press(/Just sold out for tonight, sorry!/)
    await settle()
    expect(document.querySelector<HTMLInputElement>('dialog input[type="text"]')?.value).toBe('Just sold out for tonight, sorry!')
  })

  test('home kitchen shows live schedule summary and farm season offers 1-tap starter boxes', async () => {
    await render(`
      <main>
        <HomeKitchenControls city="Mar Vista" :openDays="[2, 4, 6]" prepTimeMinutes="45" deliveryRadiusMeters="3000" />
        <FarmSeasonPanel market="Los Angeles" currency="usd" boxesNext="4" activeMembers="8" pausedMembers="1" />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="home-kitchen-summary"]')), 'home kitchen summary')
    expect(document.querySelector('[data-testid="home-kitchen-summary"]')?.textContent).toContain('Open 3 days')
    expect(document.querySelector('[data-testid="home-kitchen-summary"]')?.textContent).toContain('45 min prep')

    press(/New share box/)
    await until(() => Boolean(document.querySelector('[data-testid="farm-box-templates"]')), 'farm box templates')
    press(/Weekly Veggie Box/)
    await settle()
    const inputs = all('#farm-season form input') as HTMLInputElement[]
    expect(inputs[0]?.value).toBe('Weekly Veggie Box')
    expect(inputs[1]?.value).toBe('34.00')
    expect(button(/Save share box/)).toBeDefined()
  })
})

describe('round 4 user story upgrades', () => {
  test('post-order rating offers 1-tap All delicious and explains missing restaurant stars', async () => {
    answers((url) => {
      if (url === '/api/orders/track/rate-1/rating') {
        return Response.json({
          data: {
            id: 40,
            orderType: 'PICKUP',
            deliveredAt: '2026-06-10T18:00:00Z',
            business: { slug: 'bella-roma', name: 'Bella Roma', hue: 20, hueEnd: 40, iconClass: 'i-hugeicons-restaurant-01' },
            courier: null,
            items: [
              { id: 1, name: 'Margherita', iconClass: 'i-hugeicons-restaurant-01', photo: '', photoBlur: '' },
              { id: 2, name: 'Tiramisu', iconClass: 'i-hugeicons-restaurant-01', photo: '', photoBlur: '' },
            ],
            rated: null,
          },
        })
      }
      return undefined
    })

    await page('rate.stx', '/rate?code=rate-1')
    await until(() => Boolean(document.querySelector('[data-testid="rate-like-all"]')), 'like all button')
    expect(document.querySelector('[data-testid="rate-stars-hint"]')?.textContent).toContain('star rating')

    press(/All delicious/)
    await settle()
    const thumbsUp = all('button[aria-label^="Liked "]')
    expect(thumbsUp.length).toBe(2)
    expect(thumbsUp.every(btn => btn.getAttribute('aria-pressed') === 'true')).toBe(true)
  })

  test('table booking offers 1-tap special request chips and copy details after confirming', async () => {
    answers((url, init) => {
      if (url.startsWith('/api/businesses/bella-roma/reservations') && init?.method !== 'POST') {
        return Response.json({
          data: {
            today: '2026-06-10',
            date: '2026-06-10',
            slots: [{ time: '19:00', label: '7:00 PM' }],
          },
        })
      }
      if (url === '/api/businesses/bella-roma/reservations' && init?.method === 'POST') {
        return Response.json({
          data: { id: 12, confirmationCode: 'TP-9988', reservedDate: '2026-06-10', timeSlot: '19:00', partySize: 2 },
        })
      }
      return undefined
    })

    await render('<main><PlaceReservationCard slug="bella-roma" /></main>')
    await until(() => Boolean(all('button').find(btn => /7:00 PM/.test(btn.textContent ?? ''))), 'slot button')
    press(/7:00 PM/)
    await until(() => Boolean(document.querySelector('[data-testid="reservation-note-chips"]')), 'note chips')

    press(/^Birthday$/)
    press(/^Patio \/ Outdoor$/)
    await settle()
    const notesInput = document.querySelector<HTMLInputElement>('[data-testid="reservation-form"] input[maxlength="200"]')!
    expect(notesInput.value).toBe('Birthday, Patio / Outdoor')

    const nameInput = document.querySelector<HTMLInputElement>('[data-testid="reservation-guest-name"]')!
    nameInput.value = 'Chris'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    document.querySelector<HTMLButtonElement>('[data-testid="reservation-submit-btn"]')!.click()
    await until(() => Boolean(document.querySelector('[data-testid="reservation-copy-code"]')), 'copy details button')
    expect(document.querySelector('[data-testid="reservation-confirmed"]')?.textContent).toContain('TP-9988')
  })

  test('walk-in waitlist prefills signed-in name and offers 1-tap party size pills', async () => {
    const account = signedIn()
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/businesses/bella-roma/waitlist')
        return Response.json({ data: { acceptsWaitlist: true, partyCount: 2 } })
      return undefined
    })

    await render('<main><PlaceWaitlistWidget slug="bella-roma" /></main>')
    await until(() => words().includes('2 parties waiting'), 'waitlist loaded')
    press(/Join waitlist/)
    await until(() => Boolean(document.querySelector('[data-testid="waitlist-party-pills"]')), 'party pills')
    await until(() => (document.querySelector<HTMLInputElement>('form input[type="text"]')?.value ?? '').length > 0, 'prefilled name')
    expect(document.querySelector<HTMLInputElement>('form input[type="text"]')?.value).toBe(account.user.name)

    press(/^4$/)
    await settle()
    expect(document.querySelector<HTMLInputElement>('form input[type="number"]')?.value).toBe('4')
  })

  test('saved addresses offers 1-tap Home/Work label chips and place review shows 20-char counter', async () => {
    const account = signedIn()
    answers((url) => {
      if (url === '/api/addresses')
        return Response.json({ data: [] })
      return undefined
    })
    await render(`
      <script client>
        const acct = state({ id: 1 })
        const comp = state({ posting: false, ratePath: '', rating: 5, authorName: 'Chris', title: '', body: 'Short note', dishes: '', error: '' })
      </script>
      <main>
        <AccountAddresses :account="acct()" />
        <PlaceReviews :isPartner="true" :reviews="[]" :loading="false" :canReview="true" :wroteOne="false" :composer="comp()" />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="address-label-presets"]')), 'address presets')
    press(/^Work$/)
    await settle()
    const labelInput = document.querySelector<HTMLInputElement>('form input[maxlength="40"]')!
    expect(labelInput.value).toBe('Work')

    expect(document.querySelector('[data-testid="review-length-hint"]')?.textContent).toContain('10 / 20 characters minimum')
    expect(account.user.name.length).toBeGreaterThan(0)
  })

  test('merchant growth tools loads sample menu and shows live waitlist host stand state', async () => {
    answers((url) => {
      if (url.includes('/analytics'))
        return Response.json({ data: { orderCount: 5, grossRevenueCents: 10000, repeatBuyerRatePercent: 40, estimatedCommissionSavedCents: 2500, topDishes: [] } })
      if (url.includes('/kitchen-status'))
        return Response.json({ data: { printerHost: '', printerPort: 9100 } })
      if (url.includes('/waitlist'))
        return Response.json({ data: { acceptsWaitlist: true, entries: [] } })
      if (url.includes('/photos'))
        return Response.json({ data: [] })
      return undefined
    })

    await render('<main><MerchantGrowthTools slug="bella-roma" currency="usd" /></main>')
    await until(() => Boolean(document.querySelector('[data-testid="import-sample-btn"]')), 'sample menu button')
    press(/Load example menu/)
    await settle()
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toContain('# Starters')

    await until(() => Boolean(document.querySelector('[data-testid="waitlist-host-count"]')), 'host waitlist count')
    expect(document.querySelector('[data-testid="waitlist-host-count"]')?.textContent).toContain('0 waiting')
    expect(document.querySelector('[data-testid="waitlist-host-empty"]')?.textContent).toContain('Live waitlist is on')
  })

  test('claims queue filters by verification status and removal intent with direct email link', async () => {
    const account = signedIn()
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url === '/api/claims') {
        return Response.json({
          data: [
            { id: 1, status: 'pending', businessName: 'Nonna Pia', businessCity: 'Austin', claimantName: 'Pia', claimantEmail: 'pia@nonna.test', role: 'owner', intent: 'claim_orders', emailVerified: true, domainVerified: false, referenceCode: 'CLM-1', message: 'Hi' },
            { id: 2, status: 'pending', businessName: 'Old Cafe', businessCity: 'Austin', claimantName: 'Bob', claimantEmail: 'bob@old.test', role: 'owner', intent: 'remove_listing', emailVerified: false, domainVerified: false, referenceCode: 'CLM-2', message: 'Remove please' },
          ],
        })
      }
      return undefined
    })

    await page('claims.stx')
    await until(() => Boolean(document.querySelector('[data-testid="claims-filter-bar"]')), 'claims filter bar')
    expect(document.querySelector('[data-testid="claim-email-link"]')?.getAttribute('href')).toContain('mailto:')

    press(/Removal requests \(1\)/)
    await settle()
    expect(words()).toContain('Old Cafe')
    expect(words()).not.toContain('Nonna Pia')

    press(/Email confirmed \(1\)/)
    await settle()
    expect(words()).toContain('Nonna Pia')
    expect(words()).not.toContain('Old Cafe')
  })
})

describe('round 5 user story upgrades', () => {
  test('community Q&A offers 1-tap popular question chips for signed-in diners', async () => {
    const account = signedIn()
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: account })
      if (url.startsWith('/api/businesses/bella-roma/questions'))
        return Response.json({ data: { questions: [], total: 0, nextOffset: null } })
      return undefined
    })

    await render('<main><PlaceCommunity slug="bella-roma" name="Bella Roma" /></main>')
    await until(() => Boolean(document.querySelector('[data-testid="community-quick-questions"]')), 'quick question chips')
    press(/Is there outdoor patio seating\?/)
    await settle()
    const input = document.querySelector<HTMLInputElement>('input[id$="community-question"], #community-question')!
    expect(input.value).toBe('Is there outdoor patio seating?')
  })

  test('discover filter panel shows live active filter count badge', async () => {
    await render(`
      <main>
        <DiscoverFilterPanel
          :cuisineFilters="[{ value: 'italian', label: 'Italian', count: 5 }]"
          :cuisines="['italian']"
          :priceHistogram="[]"
          averagePrice="$$"
          :maxPrice="2"
          :minRating="4.5"
          :dietary="[]"
          :maxEta="0"
          :total="12"
          currency="$"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="discover-active-filters"]')), 'active filter badge')
    expect(document.querySelector('[data-testid="discover-active-filters"]')?.textContent).toContain('3 active')
  })

  test('search hub displays a helpful no-instant-matches card with clear button', async () => {
    const calls = answers((url) => {
      if (url.startsWith('/api/discover/search-hub'))
        return Response.json({ data: { orderAgain: [], dishesYoullLove: [], topCategories: [] } })
      if (url.startsWith('/api/search/typeahead'))
        return Response.json({ data: { places: [], dishes: [] } })
      return undefined
    })

    await page('search.stx')
    const input = document.querySelector<HTMLInputElement>('[data-testid="search-hub-input"]')!
    input.value = 'zzznomatch'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await until(() => calls.some(call => call.url.startsWith('/api/search/typeahead')), 'typeahead fetch')
    await until(() => Boolean(document.querySelector('[data-testid="search-hub-no-instant"]')), 'no instant matches card')
    expect(words()).toContain('No instant matches yet')

    document.querySelector<HTMLButtonElement>('[data-testid="search-hub-no-instant"] button')?.click()
    await until(() => input.value === '', 'cleared search input')
    expect(input.value).toBe('')
  })

  test('password reset displays live length and match checklist as user types', async () => {
    answers((url) => {
      if (url === '/password/verify-token')
        return Response.json({ ok: true })
      return undefined
    })

    await page('reset-password.stx', '/reset-password#token=abc123&email=owner%40tipami.test')
    await until(() => Boolean(document.querySelector('input[name="password"]')), 'reset password form')
    const checks = () => Array.from(document.querySelectorAll('[data-testid="password-live-checks"] li')).map(li => li.className)
    expect(checks()[0]).not.toContain('web-text-mint-ink')
    expect(checks()[1]).not.toContain('web-text-mint-ink')

    const pw = document.querySelector<HTMLInputElement>('input[name="password"]')!
    const rep = document.querySelector<HTMLInputElement>('input[name="password_confirmation"]')!
    pw.value = 'FreshKitchen2026!'
    pw.dispatchEvent(new Event('input', { bubbles: true }))
    rep.value = 'FreshKitchen2026!'
    rep.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(checks()[0]).toContain('web-text-mint-ink')
    expect(checks()[1]).toContain('web-text-mint-ink')
  })
})

describe('round 6 user story upgrades', () => {
  test('merchant payout connect shows clear status badge and 3-minute checklist', async () => {
    answers((url) => {
      if (url.includes('/api/manage/nonna-pia/stripe-connect'))
        return Response.json({ data: { state: 'onboarding', connected: true, canOnboard: true } })
      return undefined
    })

    await render(`<main><ManageStripeConnect slug="nonna-pia" :owner="true" :resume="false" /></main>`)
    await until(() => Boolean(document.querySelector('[data-testid="merchant-payout-badge"]')), 'merchant payout badge')
    expect(document.querySelector('[data-testid="merchant-payout-badge"]')?.textContent).toContain('Action needed')
    expect(document.querySelector('[data-testid="merchant-payout-checklist"]')?.textContent).toContain('3 min')
  })

  test('owner analytics highlights busiest hour and provides print summary button', async () => {
    answers((url) => {
      if (url.includes('/api/merchant/nonna-pia/analytics')) {
        return Response.json({
          data: {
            slug: 'nonna-pia',
            windowDays: 30,
            grossRevenueCents: 125000,
            orderCount: 42,
            averageOrderCents: 2976,
            repeatBuyerRatePercent: 38,
            estimatedCommissionSavedCents: 31250,
            topDishes: [],
            peakHours: [
              { hour: 12, orders: 6 },
              { hour: 19, orders: 14 },
            ],
          },
        })
      }
      return undefined
    })

    await render(`
      <main>
        <OwnerAnalytics
          slug="nonna-pia"
          currency="usd"
          :ui="{ rangeDays: '{days}d', reportLoading: 'Loading', reportError: 'Error', reportRetry: 'Retry', revenue: 'Revenue {days}d', orders: 'Orders {days}d', avgOrder: 'Avg', repeat: 'Repeat', savedComm: 'Saved', topDishes: 'Top dishes', dishesEmpty: 'No dishes', unitsSold: '{count} sold', approval: '{percent}%', peakHours: 'Peak hours', peakEmpty: 'No hours' }"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="analytics-busiest-tip"]')), 'busiest hour tip')
    expect(document.querySelector('[data-testid="analytics-busiest-tip"]')?.textContent).toContain('19:00')
    expect(document.querySelector('[data-testid="analytics-busiest-tip"]')?.textContent).toContain('14')
    expect(Boolean(document.querySelector('[data-testid="analytics-print-btn"]'))).toBe(true)
  })

  test('food profile displays selected count badge and 1-tap clear all button', async () => {
    await render(`
      <main>
        <AccountFoodProfile
          :dietary-tags="['vegan', 'halal']"
          :allergens="['peanuts']"
          :cuisines="['italian']"
          status="ready"
          :busy="false"
          :saved="false"
          :save-failed="false"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="food-profile-count"]')), 'food profile count')
    expect(document.querySelector('[data-testid="food-profile-count"]')?.textContent).toContain('4 selected')
    expect(Boolean(document.querySelector('[data-testid="food-profile-clear"]'))).toBe(true)
  })

  test('place claim confirmation offers 1-tap copy reference button', async () => {
    await render(`
      <main>
        <PlaceClaimCard
          notPartnerBody="Unclaimed"
          claimBody="Claim this listing"
          :claim="{ open: true, intent: 'claim_orders', role: 'owner', name: 'Nonna', email: 'owner@nonna.test', phone: '', website: '', message: '', error: '', busy: false, sent: true, referenceCode: 'CLM-2026-42', verificationSent: true }"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="claim-copy-ref"]')), 'copy ref button')
    expect(words()).toContain('CLM-2026-42')
    expect(document.querySelector('[data-testid="claim-copy-ref"]')?.textContent).toContain('Copy reference')
  })

  test('marketplace delivery issues filters by issue type and search text', async () => {
    await render(`
      <main>
        <MarketplaceDeliveryIssues
          :handovers="[{ orderId: 101, round: 1, businessName: 'Nonna Pia' }]"
          :issues="[
            { stopId: 1, orderId: 202, type: 'pickup', source: 'stop', businessName: 'Marisol Cocina', courierName: 'Alex', marketName: 'LA', reason: 'Kitchen closed', reportedAt: '2026-12-29T18:00:00Z', canRetry: true, canReopen: false, canCancel: true, retrying: false, paymentState: null },
            { stopId: 2, orderId: 303, type: 'dropoff', source: 'stop', businessName: 'Oma Berta', courierName: 'Sam', marketName: 'NRW', reason: 'No bell', reportedAt: '2026-12-29T18:10:00Z', canRetry: false, canReopen: true, canCancel: true, retrying: false, paymentState: null }
          ]"
          :can-recover="true"
          :refreshing="false"
          :working="false"
          :labels="{ numberLocale: 'en', orderReference: 'Order #{id}', assignmentReleased: 'Released', pickupFailed: 'Pickup failed', dropoffFailed: 'Drop-off failed', reopenDispatch: 'Reopen', retryPickup: 'Retry', dispatchReplacement: 'Replace' }"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="delivery-issues-total"]')), 'delivery issues total')
    expect(document.querySelector('[data-testid="delivery-issues-total"]')?.textContent?.trim()).toBe('3')

    press(/Failed pickups/)
    await settle()
    expect(words()).toContain('Marisol Cocina')
    expect(words()).not.toContain('Oma Berta')

    press(/All \(3\)/)
    await settle()
    const searchInput = document.querySelector<HTMLInputElement>('[data-testid="delivery-issues-search"]')!
    searchInput.value = '303'
    searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(words()).toContain('Oma Berta')
    expect(words()).not.toContain('Marisol Cocina')
  })
})

describe('round 7 user story upgrades', () => {
  test('partner savings calculator applies 1-tap kitchen presets and exposes claim CTA', async () => {
    await render(`<main><PartnerSavingsCalculator /></main>`)
    await until(() => Boolean(document.querySelector('[data-testid="calculator-presets"]')), 'calculator presets')
    expect(document.querySelector('[data-testid="calculator-claim-cta"]')?.getAttribute('href')).toBe('#claim')

    press(/Busy takeout kitchen/)
    await settle()
    expect(words()).toContain('900')
    expect(words()).toContain('30%')
  })

  test('loyalty stamp card shows plain-language remaining orders nudge', async () => {
    answers((url) => {
      if (url.startsWith('/api/loyalty')) {
        return Response.json({
          data: {
            cards: [{ businessSlug: 'nonna-pia', stamps: 3, readyToRedeem: false, redeemAtCheckout: false, minOrderCents: 0 }],
          },
        })
      }
      return undefined
    })

    await render(`<main><PlaceLoyaltyCard slug="nonna-pia" :targetStamps="5" :rewardCents="0" :rewardPercent="25" currency="usd" locale="en" /></main>`)
    await until(() => Boolean(document.querySelector('[data-testid="loyalty-progress-nudge"]')), 'loyalty nudge')
    expect(document.querySelector('[data-testid="loyalty-progress-nudge"]')?.textContent).toContain('Only 2 more orders')
  })

  test('review moderation queue shows live count badges and filters by search text', async () => {
    await render(`
      <main>
        <MarketplaceReviewQueue
          :flags="[{ id: 1, businessName: 'Nonna Pia', reason: 'spam', reviewTitle: 'Promo link', reviewBody: 'Spam text', details: '', createdAt: '2026-12-29T18:00:00Z' }]"
          :held="[{ id: 2, businessName: 'Marisol Cocina', authorName: 'Alex', rating: 5, title: 'Great tacos', body: 'Loved the salsa', heldAt: '2026-12-29T18:05:00Z' }]"
          :working="false"
          :reasons="{ spam: 'Spam' }"
          locale="en"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="review-flags-count"]')), 'review queue badges')
    expect(document.querySelector('[data-testid="review-flags-count"]')?.textContent?.trim()).toBe('1')
    expect(document.querySelector('[data-testid="review-holds-count"]')?.textContent?.trim()).toBe('1')

    const input = document.querySelector<HTMLInputElement>('[data-testid="review-queue-search"]')!
    input.value = 'Marisol'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(words()).toContain('Marisol Cocina')
    expect(words()).not.toContain('Nonna Pia')
  })

  test('market status panel displays live markets summary and status badges', async () => {
    await render(`
      <main>
        <MarketplaceMarketStatus
          :markets="[
            { id: 1, name: 'Los Angeles', active: true, ordersPaused: false },
            { id: 2, name: 'NRW', active: true, ordersPaused: true }
          ]"
          :can-manage="true"
          :labels="{ pauseOrders: 'Pause', resumeOrders: 'Resume' }"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="markets-live-summary"]')), 'markets summary')
    expect(document.querySelector('[data-testid="markets-live-summary"]')?.textContent).toContain('1 of 2 markets live')
    expect(words()).toContain('Live')
    expect(words()).toContain('Paused')
  })

  test('forgot password confirmation echoes the address entered and spam hint', async () => {
    answers((url) => {
      if (url === '/password/forgot')
        return Response.json({ ok: true })
      return undefined
    })

    await page('forgot-password.stx')
    const emailInput = document.querySelector<HTMLInputElement>('input[name="email"]')!
    emailInput.value = 'chef@nonna.test'
    emailInput.dispatchEvent(new Event('input', { bubbles: true }))
    press(/Send the link/)
    await until(() => Boolean(document.querySelector('[data-testid="forgot-sent-address"]')), 'forgot sent address')
    expect(document.querySelector('[data-testid="forgot-sent-address"]')?.textContent).toContain('chef@nonna.test')
    expect(words()).toContain('spam')
  })
})

describe('round 8 user story upgrades', () => {
  test('marketplace reversals sorts urgent disputes first, summarizes held funds, and adds copy reference', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    await render(`
      <main>
        <MarketplaceReversals
          :reversals="[
            { id: 10, kind: 'refund', status: 'succeeded', reason: 'requested_by_customer', amountCents: 1200, withdrawnCents: 1200, currency: 'usd', reference: 're_abc123', orderId: 101, tabId: null, businessName: 'Nonna Pia', evidenceDueAt: null },
            { id: 20, kind: 'dispute', status: 'needs_response', reason: 'fraudulent', amountCents: 3500, withdrawnCents: 3500, currency: 'usd', reference: 'dp_urgent99', orderId: 202, tabId: null, businessName: 'Marisol Cocina', evidenceDueAt: ${nowSec + 6 * 3600} }
          ]"
          :disabled="false"
          :labels="{ numberLocale: 'en', orderReference: 'Order #{id}' }"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="reversals-summary-bar"]')), 'reversals summary bar')
    expect(document.querySelector('[data-testid="reversals-urgent-badge"]')?.textContent).toContain('1 due soon')
    expect(document.querySelector('[data-testid="reversals-held-totals"]')?.textContent).toContain('$47.00')
    const orderIds = Array.from(document.querySelectorAll('[data-reversal-id]')).map(el => el.getAttribute('data-reversal-id'))
    expect(orderIds).toEqual(['20', '10'])
    expect(document.querySelectorAll('[data-testid="reversal-copy-ref"]').length).toBe(2)
  })

  test('admin marketplace config shows formatted currency previews, active feature count, and unsaved badge', async () => {
    answers((url) => {
      if (url === '/api/config/marketplace') {
        return Response.json({
          data: {
            features: { loyalty: true, rescueBags: true, localsSeal: true, merchantReferrals: true, groupOrdering: true, restaurantStory: true, tastePreferences: false },
            loyalty: { defaultTargetStamps: 5, defaultRewardPercent: 50, maxDiscountCapCents: 5000, stampExpiryDays: 0 },
            surplus: { minDiscountPercent: 30, maxQuantityPerReservation: 5 },
            localsSeal: { minFiveStarReviews: 3, minRatingAverage: 4.6, minRatingCount: 5 },
            referrals: { merchantBonusCents: { usd: 5000, eur: 4500 }, autoCreditLedger: true },
          },
        })
      }
      return undefined
    })

    await render(`<main><AdminMarketplaceConfig /></main>`)
    await until(() => Boolean(document.querySelector('[data-testid="admin-features-active"]')), 'admin config loaded')
    expect(document.querySelector('[data-testid="admin-features-active"]')?.textContent).toContain('6 of 7 features on')
    expect(document.querySelector('[data-testid="admin-cap-preview"]')?.textContent).toContain('$50.00')
    expect(document.querySelector('[data-testid="admin-bonus-usd-preview"]')?.textContent).toContain('$50.00')
    expect(document.querySelector('[data-testid="admin-bonus-eur-preview"]')?.textContent).toContain('45')
    expect(document.querySelector('[data-testid="admin-unsaved-badge"]')).toBeNull()

    press(/Customer stamp cards/)
    await until(() => Boolean(document.querySelector('[data-testid="admin-unsaved-badge"]')), 'unsaved changes badge')
    expect(document.querySelector('[data-testid="admin-features-active"]')?.textContent).toContain('5 of 7 features on')
  })

  test('farm box holds displays total summary badge and filters by farm or market', async () => {
    await render(`
      <main>
        <MarketplaceFarmHolds
          :holds="[
            { key: 'h1', farm: 'Sun Valley Farm', market: 'Los Angeles', reason: 'billing', packingDate: '2026-12-31', count: 8 },
            { key: 'h2', farm: 'Hof Stever', market: 'NRW', reason: 'paused', packingDate: '2026-12-31', count: 6 }
          ]"
          :copy="{ billing: { title: 'Billing issue', nextStep: 'Retry payment' }, paused: { title: 'Paused', nextStep: 'Resume' } }"
          locale="en"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="farm-holds-summary"]')), 'farm holds summary')
    expect(document.querySelector('[data-testid="farm-holds-summary"]')?.textContent).toContain('14 boxes held across 2 farms')

    const search = document.querySelector<HTMLInputElement>('[data-testid="farm-holds-search"]')!
    search.value = 'Hof Stever'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(words()).toContain('Hof Stever')
    expect(words()).not.toContain('Sun Valley Farm')
  })

  test('farm share plans highlights selected plan and offers change plan button', async () => {
    const plan = { id: 1, name: 'Weekly Veggie Box', description: 'Seasonal produce', priceCents: 3200, cadence: 'weekly', dayOfWeek: 6, feeds: '2-3', market: 'los-angeles', ordersPaused: false, offersPickup: true, offersDelivery: true, testCheckout: false }
    await render(`
      <main>
        <PlaceSharePlans
          :live-money="false"
          :plans="[${JSON.stringify(plan).replace(/"/g, '\'')}]"
          :share="{ plan: ${JSON.stringify(plan).replace(/"/g, '\'')}, name: '', fulfilment: 'pickup', address: '', error: '', joined: null }"
        />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="share-plan-selected"]')), 'selected plan badge')
    expect(document.querySelector('[data-testid="share-plan-selected"]')?.textContent).toContain('Selected')
    expect(document.querySelector('[data-testid="share-plan-change"]')?.textContent).toContain('Change plan')
  })
})

describe('round 9 everyday navigation, clarity, and accessibility upgrades', () => {
  test('header exposes Orders and Saved to guests and footer toggles Larger text and High contrast globally', async () => {
    answers((url) => {
      if (url === '/api/me')
        return Response.json({ data: { user: null } })
      return undefined
    })

    await page('terms.stx', '/terms')
    const navLinks = Array.from(document.querySelectorAll('.storefront-nav-links a')).map(a => a.getAttribute('href'))
    expect(navLinks).toContain('/orders')
    expect(navLinks).toContain('/saved')
    expect(document.querySelector('.header-kbd')).toBeNull()

    await until(() => Boolean(document.querySelector('[data-testid="footer-large-text"]')), 'footer a11y toggles')
    const largeBtn = document.querySelector<HTMLButtonElement>('[data-testid="footer-large-text"]')!
    const contrastBtn = document.querySelector<HTMLButtonElement>('[data-testid="footer-high-contrast"]')!
    largeBtn.click()
    contrastBtn.click()
    await settle()
    expect(document.documentElement.classList.contains('a11y-large-text')).toBe(true)
    expect(document.documentElement.classList.contains('a11y-high-contrast')).toBe(true)
    // Reset cleanly for subsequent tests.
    largeBtn.click()
    contrastBtn.click()
    await settle()
    expect(document.documentElement.classList.contains('a11y-large-text')).toBe(false)
    expect(document.documentElement.classList.contains('a11y-high-contrast')).toBe(false)
  })

  test('empty track page auto-detects an active order and shows a 1-tap Track live card', async () => {
    answers((url) => {
      if (url === '/api/orders/mine') {
        return Response.json({
          data: [
            { id: 88, status: 'PROCESSING', trackingToken: 'tok-live-88', businessName: 'Nonna Pia' },
          ],
        })
      }
      return undefined
    })

    await page('track.stx', '/track')
    await until(() => Boolean(document.querySelector('[data-testid="tracking-active-shortcut"]')), 'active order shortcut')
    const card = document.querySelector('[data-testid="tracking-active-shortcut"]')!
    expect(card.textContent).toContain('Nonna Pia')
    expect(card.querySelector('a')?.getAttribute('href')).toContain('/track?code=tok-live-88')
  })

  test('account page reassures guests and shows quick navigation links once signed in', async () => {
    const baseAccount = { user: null as null | { id: number, name: string, email: string }, providers: [], carries: { saved: 0, orders: 0, reviews: 0, shares: 0 } }
    answers((url) => {
      if (url === '/api/account')
        return Response.json({ data: baseAccount })
      if (url === '/api/me')
        return Response.json({ data: { user: baseAccount.user } })
      return undefined
    })

    await page('account.stx', '/account')
    await until(() => Boolean(document.querySelector('[data-testid="account-guest-reassure"]')), 'guest reassurance')
    expect(document.querySelector('[data-testid="account-guest-reassure"]')?.textContent).toContain('No account needed')

    press(/Create account/)
    await until(() => Boolean(document.querySelector('[data-testid="account-register-pw-hint"]')), 'register password hint')
    expect(document.querySelector('[data-testid="account-register-pw-hint"]')?.textContent).toContain('At least 8 characters')

    const signed = signedIn({ user: { id: 1, name: 'Maria', email: 'maria@example.test' } })
    answers((url) => {
      if (url === '/api/account')
        return Response.json({ data: { ...baseAccount, user: signed.user } })
      if (url === '/api/me')
        return Response.json({ data: signed })
      return undefined
    })
    await page('account.stx', '/account')
    await until(() => Boolean(document.querySelector('[data-testid="account-quick-links"]')), 'account quick links')
    const quick = document.querySelector('[data-testid="account-quick-links"]')?.textContent ?? ''
    expect(quick).toContain('Find food')
    expect(quick).toContain('My orders')
    expect(quick).toContain('Track order')
  })

  test('partner hero shows plain trust strip without numbered eyebrows and 404 includes quick search', async () => {
    await page('partner.stx', '/partner')
    await until(() => Boolean(document.querySelector('[data-testid="partner-trust-strip"]')), 'partner trust strip')
    expect(document.querySelector('[data-testid="partner-trust-strip"]')?.textContent).toContain('0% commission')
    expect(words()).not.toContain('01 /')

    await page('errors/404.stx', '/does-not-exist')
    await until(() => Boolean(document.querySelector('[data-testid="not-found-search"]')), '404 search box')
    expect(document.querySelector('[data-testid="not-found-search"] input[name="q"]')).not.toBeNull()
  })

  test('home hero exposes labeled dock and quick account/orders nav, and quick hub offers Track an order', async () => {
    await render(`
      <main>
        <HomeHero
          localCount="42 places in Los Angeles"
          regionName="Los Angeles"
          discoverPath="/discover"
          discoverHref="/discover?region=los-angeles"
          regionSlug="los-angeles"
          openHref="/discover?region=los-angeles&when=open"
          :openCount="12"
          placeHref="/places/nonna-pia"
          placeName="Nonna Pia"
          placeMeta="Italian · $$ · Los Angeles"
          placeEta="20 min"
          placeRating="4.9"
          :placeRatingCount="30"
          homePathPrefix=""
        />
        <HomeQuickHub regionName="Los Angeles" regionCountry="US" homePathPrefix="" discoverHref="/discover?region=los-angeles" />
      </main>
    `)
    await until(() => Boolean(document.querySelector('[data-testid="hero-labeled-dock"]')), 'hero labeled dock')
    expect(document.querySelector('[data-testid="hero-quick-nav"]')?.textContent).toContain('Orders')
    expect(document.querySelector('[data-testid="hero-quick-nav"]')?.textContent).toContain('Account')
    expect(document.querySelector('[data-testid="hero-labeled-dock"]')?.textContent).toContain('Browse')
    expect(document.querySelector('[data-testid="hero-labeled-dock"]')?.textContent).toContain('Track')
    expect(document.querySelector('[data-testid="quick-hub-track-link"]')?.getAttribute('href')).toBe('/track')
  })
})
