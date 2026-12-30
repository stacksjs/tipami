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
