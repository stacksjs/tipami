import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '../support/native-screen'

test('appends older receipts without losing the latest purchases', async () => {
  const origin = 'https://tipami.example.invalid'
  const { code } = await compileNativeBundle({
    screens: { Orders: join(process.cwd(), 'resources/native/Orders.stx') },
    initialScreen: 'Orders',
    root: process.cwd(),
    minify: true,
  })
  const receipt = { id: 72, businessName: 'Current Kitchen', status: 'PENDING', orderType: 'PICKUP', totalCents: 1399, currency: 'eur' }
  const screen = mountNativeScreen(code, 'Orders', {
    appURL: origin,
    apiBase: origin,
    secureStorage: { 'tipami.visitor': 'nativebuyerfixture' },
    api(path) {
      if (path === '/api/orders/mine')
        return { data: [receipt], next_cursor: 'earlier' }
      if (path === '/api/orders/mine?cursor=earlier')
        return { data: [{ ...receipt, id: 71, businessName: 'Earlier Kitchen' }] }
      return { data: [] }
    },
  })
  try {
    await screen.waitFor(() => screen.texts().includes('Current Kitchen'), 'latest purchase')
    screen.press(screen.byTestID('native-orders-older')!)
    await screen.waitFor(() => screen.texts().includes('Earlier Kitchen'), 'previous purchase')
    expect(screen.texts()).toContain('Current Kitchen')
    expect(screen.byTestID('native-orders-older')).toBeUndefined()
  }
  finally {
    screen.unmount()
  }
}, 30_000)
