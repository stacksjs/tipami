import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import { createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'

function fifteenMinuteDaySlots(startIso: string, count: number): string[] {
  const start = Date.parse(startIso)
  return Array.from({ length: count }, (_, index) => new Date(start + index * 15 * 60_000).toISOString())
}

test('long end-of-day delivery schedule keeps bottom clearance above the footer, preserves the UTC instant through review, and keeps the confirmed address (#298)', async () => {
  const compiled = await compileNativeBundle({
    screens: { Checkout: join(process.cwd(), 'resources/native/Checkout.stx') },
    initialScreen: 'Checkout',
    root: process.cwd(),
  })
  const origin = 'https://tipami.org'
  const slug = 'zur-schwebenden-laterne'
  const stored: Record<string, string> = {}
  const secureStorage = {
    get: (key: string) => stored[key] ?? null,
    set: (key: string, value: string) => { stored[key] = value },
    setIfAbsent(key: string, value: string) {
      if (key in stored)
        return false
      stored[key] = value
      return true
    },
  }
  const api = createNativeApi({
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage,
  }, origin)
  await api.saveToken('schedule-end-of-day-token')
  await nativeCheckout(api, { secureStorage }, slug).saveBasket([{
    productId: 1,
    quantity: 1,
    modifierIds: [],
    notes: '',
    key: 'soup',
    name: 'Bergische Kartoffelsuppe',
    labels: [],
    unitCents: 650,
  }])

  // 44 fifteen-minute slots from 12:00 PM through 10:45 PM GMT+1 (Europe/Berlin).
  const dayOneSlots = fifteenMinuteDaySlots('2026-12-15T11:00:00.000Z', 44)
  const lastSlot = dayOneSlots[dayOneSlots.length - 1]!
  expect(lastSlot).toBe('2026-12-15T21:45:00.000Z')
  const dayTwoSlots = fifteenMinuteDaySlots('2026-12-16T11:00:00.000Z', 16)

  const quotes: Array<Record<string, unknown>> = []
  const orders: Array<Record<string, unknown>> = []

  const screen = mountNativeScreen(compiled.code, 'Checkout', {
    appURL: origin,
    apiBase: origin,
    params: { slug },
    secureStorage: stored,
    capabilities: ['crypto'],
    native(module, method, args) {
      if (module === 'SecureStorage' && method === 'get')
        return screen.secureStorage[String(args[0])] ?? null
      if (module === 'Crypto' && method === 'randomUUID')
        return '11111111-2222-4333-8444-555555555298'
    },
    api(path, request) {
      if (path === '/api/me')
        return { data: { id: 1, name: 'Customer', email: 'customer@tipami.test' } }
      if (path.endsWith('/menu')) {
        return {
          data: {
            business: {
              name: 'Zur Schwebenden Laterne',
              offersDelivery: true,
              offersPickup: true,
              currency: 'eur',
              market: 'wuppertal',
            },
          },
        }
      }
      if (path.endsWith('/order-times')) {
        return {
          data: {
            state: 'open',
            timeZone: 'Europe/Berlin',
            days: [
              { date: '2026-12-15', slots: dayOneSlots },
              { date: '2026-12-16', slots: dayTwoSlots },
            ],
          },
        }
      }
      if (path === '/api/addresses/confirm') {
        return {
          data: {
            line: 'Neumarkt 10',
            city: 'Wuppertal',
            postalCode: '',
            confirmationToken: 'wuppertal-address-confirmation',
          },
        }
      }
      if (path === '/api/orders/quote') {
        const body = JSON.parse(String(request.body))
        quotes.push(body)
        return {
          data: {
            currency: 'eur',
            subtotalCents: 650,
            deliveryFeeCents: 350,
            serviceFeeCents: 103,
            tipCents: 0,
            totalCents: 1103,
            cashDueCents: 1103,
            walletCreditAppliedCents: 0,
            walletCreditUsableCents: 0,
            items: [{ name: 'Bergische Kartoffelsuppe', quantity: 1, lineTotalCents: 650 }],
          },
        }
      }
      if (path === '/api/orders') {
        const body = JSON.parse(String(request.body))
        orders.push(body)
        return {
          data: {
            id: 298,
            code: 'TIP-298',
            status: 'PENDING',
            orderType: 'DELIVERY',
            currency: 'eur',
            totalCents: 1103,
            scheduledFor: body.scheduledFor,
            awaitingPayment: true,
            trackingToken: '0123456789abcdef01234567',
            items: [{ name: 'Bergische Kartoffelsuppe', quantity: 1 }],
          },
        }
      }
      return { data: [] }
    },
  })

  const button = (label: string) => screen.ofType('Pressable').find(node => node.children.some(
    child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
  ))
  const shown = (id: string) => Boolean(screen.byTestID(id) && screen.byTestID(id)!.style.display !== 'none')

  try {
    await screen.waitFor(
      () => screen.texts().includes('Zur Schwebenden Laterne') && Boolean(screen.byTestID('native-checkout-fulfilment-delivery')),
      'delivery checkout loads',
    )

    screen.press(screen.byTestID('native-checkout-fulfilment-delivery')!)
    await screen.waitFor(() => Boolean(button('Use another address')), 'delivery address controls appear')
    screen.press(button('Use another address')!)
    await screen.settle()
    screen.type(screen.byTestID('native-address-street')!, 'Neumarkt 10')
    screen.type(screen.byTestID('native-address-city')!, 'Wuppertal')
    await screen.settle()
    screen.press(button('Confirm address')!)
    await screen.waitFor(() => screen.texts().includes('Neumarkt 10, Wuppertal'), 'delivery address confirms')

    screen.press(screen.byTestID('native-checkout-time-schedule')!)
    await screen.waitFor(() => shown('native-schedule-sheet'), 'schedule sheet opens')

    const sheet = screen.byTestID('native-schedule-sheet')!
    const footer = screen.byTestID('native-schedule-actions')!
    const slotList = screen.byTestID('native-schedule-slots')!
    // The slot list scrolls inside the sheet (a component wrapper may stand between them).
    const within = (node: typeof sheet, target: typeof sheet): boolean => node.children
      .some(child => typeof child !== 'string' && (child === target || within(child, target)))
    expect(within(sheet, slotList)).toBe(true)
    expect(footer.style.display).not.toBe('none')
    // Bottom clearance inside the scroll container keeps the final slot clear of the fixed footer.
    expect(Number(slotList.style.paddingBottom)).toBeGreaterThanOrEqual(24)

    screen.press(screen.byTestID('native-schedule-day-2026-12-15')!)
    await screen.settle()
    expect(slotList.children.length).toBe(44)

    const lastSlotRow = screen.byTestID(`native-schedule-slot-${lastSlot}`)!
    expect(lastSlotRow).toBeDefined()
    expect(lastSlotRow.props.accessibilityLabel).toMatch(/^10:45 PM (CET|GMT\+1)$/)
    expect(screen.byTestID('native-schedule-save')?.props.disabled).toBe(true)

    screen.press(lastSlotRow)
    await screen.waitFor(
      () => screen.byTestID(`native-schedule-slot-${lastSlot}`)?.props.accessibilityState?.selected === true
        && screen.byTestID('native-schedule-save')?.props.disabled === false,
      'last slot of the day can be selected and enables Save',
    )

    screen.press(screen.byTestID('native-schedule-save')!)
    await screen.waitFor(() => !shown('native-schedule-sheet'), 'saving closes the schedule sheet')

    // Confirmed address survives schedule selection and the schedule card stays selected.
    expect(screen.texts()).toContain('Neumarkt 10, Wuppertal')
    expect(screen.byTestID('native-checkout-time-schedule')?.props.accessibilityState).toEqual({ selected: true })
    expect(screen.byTestID('native-checkout-time-schedule')?.props.accessibilityLabel).not.toContain('Earliest:')

    // Reopening targets the saved end-of-day slot, and cancelling preserves it.
    screen.press(screen.byTestID('native-checkout-time-schedule')!)
    await screen.waitFor(() => shown('native-schedule-sheet'), 'schedule sheet reopens')
    expect(screen.byTestID('native-schedule-slots')?.props.scrollTarget).toEqual({
      id: `native-schedule-slot-${lastSlot}`,
      animated: false,
    })
    expect(screen.byTestID(`native-schedule-slot-${lastSlot}`)?.props.accessibilityState).toEqual({ selected: true })
    screen.press(screen.byTestID('native-schedule-cancel')!)
    await screen.waitFor(() => !shown('native-schedule-sheet'), 'cancelling closes the sheet without losing the saved slot')
    expect(screen.texts()).toContain('Neumarkt 10, Wuppertal')

    // Review and order placement keep both the exact UTC instant and confirmed delivery address.
    screen.press(screen.byTestID('native-quote-order')!)
    await screen.waitFor(() => quotes.length === 1 && screen.texts().includes('Review your order'), 'scheduled delivery reaches review')
    expect(quotes[0]).toMatchObject({
      fulfilment: 'delivery',
      scheduledFor: lastSlot,
      deliveryAddressToken: 'wuppertal-address-confirmation',
    })
    expect(screen.texts()).toContain('Neumarkt 10, Wuppertal')

    screen.press(screen.byTestID('native-place-order')!)
    await screen.waitFor(() => shown('native-place-review'), 'countdown review confirms handoff and schedule')
    expect(screen.texts()).toContain('Neumarkt 10, Wuppertal')
    screen.press(screen.byTestID('native-place-confirm')!)
    await screen.waitFor(() => orders.length === 1, 'review submits the scheduled delivery')
    expect(orders[0]).toMatchObject({
      fulfilment: 'delivery',
      scheduledFor: lastSlot,
      deliveryAddressToken: 'wuppertal-address-confirmation',
    })
  }
  finally {
    screen.unmount()
  }
}, 45_000)
