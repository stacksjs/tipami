import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import { config } from '@stacksjs/config'
import { confirmDeliveryAddress, readConfirmedAddress } from '../../app/Actions/Customer/address-confirmation'
import { addressesFor, confirmedSavedAddress, removeAddress, saveAddress } from '../../app/Actions/Customer/addresses'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

/*
 * A buyer's delivery addresses: the signed confirmation a registry lookup
 * hands back, and the address book it is saved into. Both are personal data,
 * so most of what is tested is who may read or use an address and when.
 */

const database = refreshDatabase()
const browser = 'addressbookbrowser123456'
const otherBrowser = 'someoneelsesbrowser98765'
const KEY = 'test-key-for-the-address-book'
const originalKey = config.app.key
const point = { line: '1453 7th St', city: 'Santa Monica', postalCode: '90401', latitude: 34.017782, longitude: -118.490813 }

beforeAll(() => {
  config.app.key = KEY
})

afterAll(() => {
  config.app.key = originalKey
  setSystemTime()
})

function fakeFetch(reply: () => Promise<Response>) {
  return spyOn(globalThis, 'fetch').mockImplementation(reply as unknown as typeof fetch)
}

function sign(confirmation: object, buyer: string, context = 'tipami:delivery-address:v1'): string {
  const payload = Buffer.from(JSON.stringify(confirmation)).toString('base64url')
  const signature = createHmac('sha256', KEY).update(`${context}:${buyer}:${payload}`).digest('base64url')
  return `${payload}.${signature}`
}

function deliveringShop(marketSlug: string): string {
  const [marketId] = database.seed('markets', [factory.market({ slug: marketSlug })])
  const slug = `shop-${crypto.randomUUID().slice(0, 8)}`
  database.seed('businesses', [factory.business({ slug, market_id: marketId, is_partner: 1, offers_delivery: 1 })])
  return slug
}

describe('confirming a delivery address', () => {
  test('signs the registry\'s point for this buyer, and only this buyer can use it', async () => {
    const businessSlug = deliveringShop('los-angeles')
    const registry = fakeFetch(async () => Response.json({
      features: [{ attributes: { FullName: '7th St', NumberSuffix: '1453', ZipCode: '90401', PostComm1: 'Santa Monica' }, geometry: { x: -118.490813, y: 34.017782 } }],
    }))
    try {
      const confirmed = await confirmDeliveryAddress({ visitorToken: browser, businessSlug, line: ' 1453 7th Street ', city: 'Santa Monica', postalCode: '90401' })
      if (!confirmed.ok)
        throw new Error(confirmed.reason)
      expect(confirmed.market).toBe('los-angeles')

      expect(readConfirmedAddress(confirmed.token, { visitorToken: browser.toUpperCase() })).toMatchObject({ ...confirmed.address, market: 'los-angeles' })
      expect(readConfirmedAddress(confirmed.token, { visitorToken: otherBrowser })).toBeNull()
      expect(readConfirmedAddress(confirmed.token, { userId: 7 })).toBeNull()
    }
    finally {
      registry.mockRestore()
    }
  })

  test('refuses what it cannot look up, before asking anyone', async () => {
    const registry = fakeFetch(async () => {
      throw new Error('The registry must not be asked')
    })
    try {
      const businessSlug = deliveringShop('los-angeles')
      const ask = (fields: Partial<{ line: string, city: string, postalCode: string, visitorToken: unknown, businessSlug: string }>) =>
        confirmDeliveryAddress({ visitorToken: browser, businessSlug, line: '1453 7th Street', city: 'Santa Monica', postalCode: '90401', ...fields })

      expect(await ask({ visitorToken: 'short' })).toMatchObject({ ok: false, status: 503 })
      expect(await ask({ line: '12' })).toMatchObject({ ok: false, status: 422 })
      expect(await ask({ city: '' })).toMatchObject({ ok: false, status: 422 })
      expect(await ask({ line: '1453 7th\u0000Street' })).toMatchObject({ ok: false, status: 422 })
      expect(await ask({ postalCode: '9040' })).toMatchObject({ ok: false, status: 422 })
      expect(await ask({ businessSlug: 'not-a-shop' })).toMatchObject({ ok: false, status: 422 })
      expect(registry).not.toHaveBeenCalled()
    }
    finally {
      registry.mockRestore()
    }
  })

  test('reports a registry that is down as unavailable, not as a bad address', async () => {
    const businessSlug = deliveringShop('los-angeles')
    const registry = fakeFetch(async () => {
      throw new Error('registry down')
    })
    try {
      expect(await confirmDeliveryAddress({ visitorToken: browser, businessSlug, line: '1453 7th Street', city: 'Santa Monica', postalCode: '90401' }))
        .toMatchObject({ ok: false, status: 503 })
    }
    finally {
      registry.mockRestore()
    }
  })
})

describe('reading a confirmation back', () => {
  const buyer = `visitor:${browser}`
  const fresh = () => ({ ...point, market: 'los-angeles', expiresAt: Date.now() + 60_000 })

  test('accepts one signed for this buyer, including under the name it was signed with before the rename', () => {
    expect(readConfirmedAddress(sign(fresh(), buyer), { visitorToken: browser })).toMatchObject(point)
    expect(readConfirmedAddress(sign(fresh(), buyer, 'smakelo:delivery-address:v1'), { visitorToken: browser })).toMatchObject(point)
    expect(readConfirmedAddress(sign(fresh(), 'user:42'), { userId: 42, visitorToken: browser })).toMatchObject(point)
  })

  test('refuses one that was altered, signed in another context, or is not a token at all', () => {
    const token = sign(fresh(), buyer)
    const [payload, signature] = token.split('.')
    const moved = Buffer.from(JSON.stringify({ ...fresh(), latitude: 34.1 })).toString('base64url')

    expect(readConfirmedAddress(`${moved}.${signature}`, { visitorToken: browser })).toBeNull()
    const altered = `${payload}.${signature!.startsWith('A') ? 'B' : 'A'}${signature!.slice(1)}`
    expect(altered).not.toBe(token)
    expect(readConfirmedAddress(altered, { visitorToken: browser })).toBeNull()
    expect(readConfirmedAddress(sign(fresh(), buyer, 'tipami:something-else:v1'), { visitorToken: browser })).toBeNull()
    for (const junk of [undefined, 42, '', 'no-dot', `${'a'.repeat(1800)}.${signature}`])
      expect(readConfirmedAddress(junk, { visitorToken: browser })).toBeNull()
  })

  test('refuses one that has expired, or whose point is not a place', () => {
    setSystemTime(new Date('2026-06-15T12:00:00Z'))
    const token = sign({ ...point, market: 'los-angeles', expiresAt: Date.now() + 30 * 60_000 }, buyer)
    expect(readConfirmedAddress(token, { visitorToken: browser })).not.toBeNull()

    setSystemTime(new Date('2026-06-15T12:30:00.001Z'))
    expect(readConfirmedAddress(token, { visitorToken: browser })).toBeNull()
    setSystemTime()

    expect(readConfirmedAddress(sign({ ...fresh(), latitude: 120 }, buyer), { visitorToken: browser })).toBeNull()
  })

  test('cannot be read without the app key', () => {
    const token = sign(fresh(), buyer)
    config.app.key = ''
    try {
      expect(readConfirmedAddress(token, { visitorToken: browser })).toBeNull()
    }
    finally {
      config.app.key = KEY
    }
  })
})

describe('the address book', () => {
  test('saves a confirmed address with its point, and a typed one without', async () => {
    const confirmationToken = sign({ ...point, market: 'los-angeles', expiresAt: Date.now() + 60_000 }, `visitor:${browser}`)

    const confirmed = await saveAddress({ visitorToken: browser, label: 'Work', line: 'ignored', confirmationToken })
    const typed = await saveAddress({ visitorToken: browser, label: '', line: '  100 Demo Street ', city: 'Santa Monica' })

    expect(confirmed).toMatchObject({ ok: true, address: { label: 'Work', line: '1453 7th St', latitude: point.latitude, verifiedMarket: 'los-angeles', isDefault: true } })
    expect(typed).toMatchObject({ ok: true, address: { label: 'Home', line: '100 Demo Street', latitude: null, verifiedMarket: null, isDefault: false } })
  })

  test('refuses a confirmation that is not this buyer\'s, and too little to find', async () => {
    const stolen = sign({ ...point, market: 'los-angeles', expiresAt: Date.now() + 60_000 }, `visitor:${otherBrowser}`)

    expect(await saveAddress({ visitorToken: browser, label: 'Home', line: '1453 7th St', confirmationToken: stolen })).toMatchObject({ ok: false })
    expect(await saveAddress({ visitorToken: browser, label: 'Home', line: '12' })).toMatchObject({ ok: false })
    expect(await saveAddress({ visitorToken: 'not a token', label: 'Home', line: '100 Demo Street' })).toMatchObject({ ok: false })
    expect(database.connection().query('SELECT COUNT(*) AS n FROM addresses').get()).toEqual({ n: 0 })
  })

  test('is private to its buyer', async () => {
    const saved = await saveAddress({ visitorToken: browser, label: 'Home', line: '100 Demo Street' })
    const id = saved.address!.id

    expect(await addressesFor(otherBrowser)).toEqual([])
    expect(await addressesFor('not a token')).toEqual([])
    expect(await removeAddress(id, otherBrowser)).toBe(false)
    expect((await addressesFor(browser)).map(address => address.id)).toEqual([id])
  })

  test('always has exactly one default while it has addresses', async () => {
    const first = (await saveAddress({ visitorToken: browser, label: 'Home', line: '100 Demo Street' })).address!
    const second = (await saveAddress({ visitorToken: browser, label: 'Work', line: '200 Demo Street' })).address!
    expect((await addressesFor(browser)).map(address => [address.id, address.isDefault])).toEqual([[first.id, true], [second.id, false]])

    expect(await removeAddress(first.id, browser)).toBe(true)
    expect((await addressesFor(browser)).map(address => [address.id, address.isDefault])).toEqual([[second.id, true]])
    expect(await removeAddress(first.id, browser)).toBe(false)
  })

  test('hands checkout a saved address only for the market it was confirmed in, and only with its point', async () => {
    const customerId = await customerForVisitor(browser)
    const [placed, unplaced] = database.seed('addresses', [
      { customer_id: customerId, line: '1453 7th St', city: 'Santa Monica', postal_code: '90401', latitude: point.latitude, longitude: point.longitude, verified_market: 'los-angeles' },
      { customer_id: customerId, line: '9 Nowhere', city: 'Santa Monica', postal_code: '90401', latitude: null, longitude: null, verified_market: 'los-angeles' },
    ])

    expect(await confirmedSavedAddress(placed!, 'los-angeles', browser)).toMatchObject({ line: '1453 7th St', latitude: point.latitude, longitude: point.longitude })
    expect(await confirmedSavedAddress(placed!, 'nordrhein-westfalen', browser)).toBeNull()
    expect(await confirmedSavedAddress(placed!, 'los-angeles', otherBrowser)).toBeNull()
    expect(await confirmedSavedAddress(unplaced!, 'los-angeles', browser)).toBeNull()
  })
})
