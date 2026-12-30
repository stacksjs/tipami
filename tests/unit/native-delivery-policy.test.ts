import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { isNativeVisible, mountNativeScreen } from '../support/native-screen'

const origin = 'https://tipami.org'
const sessionTokenKey = `tipami.session:${origin}`
const bundle = compileNativeBundle({
  screens: { Checkout: join(process.cwd(), 'resources/native/Checkout.stx') },
  initialScreen: 'Checkout',
  root: process.cwd(),
})

test.each(['disabled', 'zero', 'optional', 'paused'])('native checkout respects the delivery policy (%s)', async (mode) => {
  const quotes: Array<{ tipCents: number, autonomousDelivery?: boolean }> = []
  const enabled = mode === 'zero' || mode === 'optional'
  const screen = mountNativeScreen((await bundle).code, 'Checkout', {
    appURL: origin,
    apiBase: origin,
    sessionTokenKey,
    params: { slug: 'a-shop' },
    secureStorage: {
      [sessionTokenKey]: 'fixture:first',
      'tipami.visitor': 'a'.repeat(32),
      [`tipami.checkout:${origin}:session:first:a-shop`]: JSON.stringify({
        basket: [{ productId: 1, quantity: 2, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000 }],
      }),
    },
    api(path, request) {
      if (path.endsWith('/menu'))
        return { data: { business: { name: 'A Shop', currency: 'usd', market: 'la', offersDelivery: true }, passConfig: { autonomousDeliveryEnabled: enabled, zeroTipWhenMatched: mode === 'zero' } } }
      if (path.endsWith('/order-times'))
        return { data: { state: mode === 'paused' ? 'closed' : 'open', days: [] } }
      if (path === '/api/addresses')
        return { data: [{ id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'la' }] }
      if (path === '/api/orders/quote') {
        const body = JSON.parse(String(request.body))
        quotes.push(body)
        return { data: { subtotalCents: 2000, totalCents: 2000 + body.tipCents, tipCents: body.tipCents } }
      }
      return { data: [] }
    },
  })
  try {
    await screen.waitFor(() => screen.texts().includes('Home · 1 Fixture St'), 'delivery options load')
    expect(isNativeVisible(screen, 'native-checkout-autonomous')).toBe(enabled)
    const review = screen.byTestID('native-quote-order')!
    if (mode === 'paused') {
      expect(review.props.disabled).toBe(true)
      return
    }
    screen.press(screen.ofType('Pressable').find(node => node.children.some(child =>
      typeof child !== 'string' && child.type === 'Text' && child.children.includes('Home · 1 Fixture St')))!)
    if (enabled)
      screen.press(screen.byTestID('native-checkout-autonomous')!)
    await screen.settle()
    screen.press(screen.byTestID('native-quote-order')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-checkout-tip'), 'quote loads')
    expect(Boolean(quotes[0]?.autonomousDelivery)).toBe(enabled)
    expect(quotes[0]?.tipCents).toBe(0)
    expect(isNativeVisible(screen, 'native-checkout-tip-15')).toBe(mode !== 'zero')
    if (mode !== 'zero') {
      screen.press(screen.byTestID('native-checkout-tip-15')!)
      await screen.waitFor(() => quotes.length === 2, 'tip requoted')
      expect(quotes[1]?.tipCents).toBe(300)
    }
  }
  finally {
    screen.unmount()
  }
}, 15_000)
