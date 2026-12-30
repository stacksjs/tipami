import { beforeEach, describe, expect, test } from 'bun:test'
import { translateFor } from '../../app/Actions/Locale/translate'
import { filterUpcomingReservations } from '../../app/Shared/commerce-extensions'
import { reservationTimeLabel } from '../../app/Shared/order-time'
import { down, mountedPages } from '../support/mounted-page'

/** What /orders, /saved and the reservation card say when something is missing, filtered away or about to be cancelled. */

const { answers, buttons, page, press, render, settle, signIn, until, visible, words } = await mountedPages('https://tipami.test/orders')
const en = (key: string, params?: Record<string, string>) => translateFor(key, 'en', params)

const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10)
const booking = { id: 4, uuid: 'u', businessId: 1, businessSlug: 'nonna', businessName: 'Nonna', guestName: 'Ada', guestPhone: '', partySize: 2, reservedDate: day, timeSlot: '19:30', timeLabel: '7:30 PM', timeZone: 'America/Los_Angeles', status: 'confirmed', confirmationCode: 'TP-ABC234', notes: '', createdAt: null }
const order = { id: 9, businessSlug: 'nonna', businessName: 'Nonna', status: 'COMPLETED', orderType: 'PICKUP', placedAt: '2026-12-01T19:00:00Z', timeZone: 'America/Los_Angeles', totalCents: 1900, currency: 'usd', items: ['Cacio e Pepe'], itemCount: 1, trackingToken: 'abc', ratePath: null, canReorder: false, canPay: false, canQuickRate: false, ratedStars: null, scheduledFor: null, csaBox: false, photo: '', photoSrcset: '', photoBlur: '', hue: 1, hueEnd: 2, iconClass: '' }

const shows = (testId: string) => Array.from(document.querySelectorAll(`[data-testid="${testId}"]`)).some(visible)

function type(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('my orders', () => {
  const orders = (data: unknown[]) => Response.json({ data, surplusReservations: [] })

  test('retrying older orders keeps the current receipts and appends the next page once', async () => {
    let reads = 0
    answers((url) => {
      if (url === '/api/orders/mine')
        return Response.json({ data: [order], next_cursor: 'older=' })
      if (url === '/api/orders/mine?cursor=older%3D')
        return ++reads === 1 ? down() : orders([{ ...order, id: 8, items: ['Earlier meal'] }])
      return Response.json({ data: [] })
    })
    await page('orders.stx')
    await until(() => words().includes('Cacio e Pepe'), 'latest order')
    press(/Show older orders/)
    await until(() => words().includes(en('purchase_history.older_failed')), 'retry prompt')
    expect(words()).toContain('Cacio e Pepe')
    press(/Show older orders/)
    await until(() => words().includes('Earlier meal'), 'past order')
    expect(words()).toContain('Cacio e Pepe')
    expect(words()).not.toContain(en('purchase_history.older'))
    expect(reads).toBe(2)
  })

  test('bookings that could not be read are not "ordered nothing", and come back on retry', async () => {
    let bookings = down
    answers(url => url === '/api/orders/mine' ? orders([]) : url === '/api/reservations/mine' ? bookings() : undefined)
    await page('orders.stx')
    await until(() => shows('orders-bookings-failed'), 'the failure')
    expect(words()).toContain(en('dine_out.bookings_failed'))
    expect(shows('orders-empty')).toBe(false)
    bookings = () => Response.json({ data: [booking] })
    press(/Try again|Retry/)
    await until(() => words().includes('TP-ABC234'), 'the booking')
    expect(shows('orders-bookings-failed')).toBe(false)
  })

  test('"nothing here" waits for the bookings', async () => {
    let answer: (response: Response) => void = () => {}
    const slow = new Promise<Response>((resolve) => { answer = resolve })
    answers(url => url === '/api/orders/mine' ? orders([]) : url === '/api/reservations/mine' ? slow : undefined)
    await page('orders.stx')
    await settle(200)
    expect(shows('orders-empty')).toBe(false)
    answer(Response.json({ data: [] }))
    await until(() => shows('orders-empty'), 'the empty state')
  })

  test('a search with no match says so, and one button clears it', async () => {
    answers(url => url === '/api/orders/mine' ? orders([order]) : url === '/api/reservations/mine' ? Response.json({ data: [] }) : undefined)
    await page('orders.stx')
    await until(() => words().includes('Cacio e Pepe'), 'the order')
    expect(shows('orders-no-match')).toBe(false)
    type('main input[type="search"]', 'zzz')
    await until(() => shows('orders-no-match'), 'the no-match state')
    press(new RegExp(en('common.clear_filters')))
    await until(() => words().includes('Cacio e Pepe'), 'the order again')
    expect(shows('orders-no-match')).toBe(false)
    // A filter with nothing under it is the same blank page.
    press(new RegExp(`^\\s*${en('tipami_features.orders_tab_active')}\\s*$`))
    await until(() => shows('orders-no-match'), 'the no-match state for a tab')
  })

  test('a table is written out in full, and is cancelled only after a second yes', async () => {
    const calls = answers((url, init) => url === '/api/orders/mine'
      ? orders([])
      : url === '/api/reservations/mine' ? Response.json({ data: [booking] })
        : url === '/api/reservations/4' && init?.method === 'DELETE' ? Response.json({ data: { id: 4 } }) : undefined)
    await page('orders.stx')
    await until(() => words().includes('TP-ABC234'), 'the booking')
    expect(words()).toContain(reservationTimeLabel(day, '19:30', 'en').replace(/\s/g, ' '))
    expect(words()).not.toContain(day)

    const deletes = () => calls.filter(call => call.startsWith('DELETE'))
    const cancel = new RegExp(`^\\s*${en('dine_out.cancel_reservation')}\\s*$`)
    press(cancel)
    await until(() => words().includes(en('dine_out.cancel_confirm')), 'the question')
    expect(deletes()).toEqual([])
    await until(() => document.activeElement?.textContent?.trim() === en('dine_out.cancel_keep'), 'the focus on the way out')
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await until(() => !words().includes(en('dine_out.cancel_confirm')), 'the question to go')
    expect(deletes()).toEqual([])

    press(cancel)
    await until(() => words().includes(en('dine_out.cancel_confirm')), 'the question again')
    press(new RegExp(en('dine_out.cancel_yes')))
    await until(() => !words().includes('TP-ABC234'), 'the booking to go')
    expect(deletes()).toHaveLength(1)
  })
})

test('tonight stays upcoming until the restaurant\'s own midnight', () => {
  const evening = new Date('2026-12-24T03:30:00Z') // 7:30 PM on the 23rd in Los Angeles
  const tonight = { status: 'confirmed', reservedDate: '2026-12-23', timeZone: 'America/Los_Angeles' }
  expect(filterUpcomingReservations([tonight], undefined, evening)).toEqual([tonight])
  expect(filterUpcomingReservations([{ ...tonight, timeZone: 'Europe/Berlin' }], undefined, evening)).toEqual([])
})

test('a reservation reads in the page\'s language, on the restaurant\'s clock', () => {
  const plain = (text: string) => text.replace(/\s/g, ' ')
  // Whether "at" or a comma joins the two is up to the language data the engine ships.
  expect(plain(reservationTimeLabel('2026-12-24', '19:30', 'en'))).toMatch(/^Thu, Dec 24(?:,| at) 7:30 PM$/)
  expect(plain(reservationTimeLabel('2026-12-24', '19:30', 'de'))).toMatch(/Do.*24\. Dez.*19:30/)
  expect(plain(reservationTimeLabel('2026-12-24', '19:30', 'nl'))).toMatch(/do.*24 dec.*19:30/)
  expect(reservationTimeLabel('someday', '19:30', 'en')).toBe('someday 19:30')
})

describe('the reservation card', () => {
  test('cancels a table just booked only after a second yes', async () => {
    const calls = answers((url, init) => init?.method === 'POST' && url.endsWith('/reservations')
      ? Response.json({ data: booking })
      : init?.method === 'DELETE' ? Response.json({ data: { id: 4 } })
        : url.includes('/reservations?') ? Response.json({ data: { today: day, date: day, slots: [{ time: '19:30', label: '7:30 PM', seatsAvailable: 10 }] } }) : undefined)
    await render('<PlaceReservationCard slug="nonna" />')
    await until(() => buttons(/7:30\sPM/).length > 0, 'the times')
    press(/7:30\sPM/)
    await until(() => document.querySelector('[data-testid="reservation-guest-name"]') !== null, 'the form')
    type('[data-testid="reservation-guest-name"]', 'Ada')
    press(new RegExp(en('dine_out.confirm_cta')))
    await until(() => words().includes('TP-ABC234'), 'the booking')
    expect(words()).toContain(reservationTimeLabel(day, '19:30', 'en').replace(/\s/g, ' '))

    press(new RegExp(`^\\s*${en('dine_out.cancel_reservation')}\\s*$`))
    await until(() => words().includes(en('dine_out.cancel_confirm')), 'the question')
    expect(calls.filter(call => call.startsWith('DELETE'))).toEqual([])
    press(new RegExp(en('dine_out.cancel_yes')))
    await until(() => calls.some(call => call.startsWith('DELETE')), 'the request')
  })
})

describe('saved places', () => {
  beforeEach(signIn)
  const place = (slug: string, more = {}) => ({ slug, name: slug.toUpperCase(), type: 'home_kitchen', cuisine: '', city: 'Berlin', priceTier: 2, currency: 'eur', ratingAverage: 0, ratingCount: 0, isPartner: true, note: '', savedAt: null, iconClass: '', photo: '', photoSrcset: '', photoBlur: '', hue: 1, hueEnd: 2, icon: '', ...more })
  const savedUrl = (url: string) => url === '/api/saved'

  test('lists that could not be read are not "no lists yet"', async () => {
    let lists = down
    answers(url => savedUrl(url) ? Response.json({ data: [] }) : url === '/api/lists/mine' ? lists() : undefined)
    await page('saved.stx')
    await until(() => shows('saved-lists-failed'), 'the failure')
    expect(words()).not.toContain(en('social.no_lists_yet'))
    lists = () => Response.json({ data: [] })
    press(/Try again|Retry/)
    await until(() => words().includes(en('social.no_lists_yet')), 'the empty lists')
    expect(shows('saved-lists-failed')).toBe(false)
  })

  test('a list that was not created says so and keeps its title', async () => {
    answers((url, init) => savedUrl(url)
      ? Response.json({ data: [] })
      : url === '/api/lists/mine' ? Response.json({ data: [] })
        : url === '/api/lists' && init?.method === 'POST' ? Promise.reject(new TypeError('offline')) : undefined)
    await page('saved.stx')
    await until(() => words().includes(en('social.no_lists_yet')), 'the lists')
    press(new RegExp(`^\\s*${en('social.create_list')}\\s*$`))
    await until(() => document.querySelector('form.mt-6 input[required]') !== null, 'the form')
    type('form.mt-6 input[required]', 'Sunday noodles')
    await settle()
    document.querySelector('form.mt-6')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => words().includes(en('common.action_failed')), 'the error')
    expect((document.querySelector('form.mt-6 input[required]') as HTMLInputElement).value).toBe('Sunday noodles')
  })

  test('a search with no match says so and clears, and a place without a cuisine is named by its kind', async () => {
    answers(url => savedUrl(url) ? Response.json({ data: [place('amma'), place('bibi', { cuisine: 'Thai' })] }) : url === '/api/lists/mine' ? Response.json({ data: [] }) : undefined)
    await page('saved.stx')
    await until(() => words().includes('AMMA'), 'the places')
    expect(words()).toContain(`${en('types.home_kitchen')} · Berlin`)
    expect(words()).toContain('Thai · Berlin')
    type('main input[type="search"]', 'zzz')
    await until(() => shows('saved-no-match'), 'the no-match state')
    press(new RegExp(en('common.clear_filters')))
    await until(() => words().includes('AMMA'), 'the places again')
  })
})
