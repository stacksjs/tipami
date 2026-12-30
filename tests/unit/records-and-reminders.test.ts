import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGuards } from '../../app/Actions/Admin/guards'
import { activeSurplusBags } from '../../app/Actions/Business/surplus'
import { surplusDropsFor } from '../../app/Actions/Business/surplus-schedule'
import { pruneOldRecords } from '../../app/Actions/Maintenance/prune-records'
import { trendingDishes } from '../../app/Actions/Social/discovery'
import { markSocialNotificationsRead, socialNotificationsFor } from '../../app/Actions/Social/notifications'
import { trimTileCache } from '../../app/Actions/Tiles/serve'
import { customerForAccount } from '../../app/Actions/Visitor/identity'
import { notificationRows } from '../../resources/lib/header-notifications'
import { factory, refreshDatabase } from '../support/database'

/** The inbox, the trending rail, the guards page and the nightly clean-ups. */

const database = refreshDatabase()
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000)
const sql = (date: Date) => date.toISOString().replace('T', ' ').slice(0, 19)

let marketSlug = ''
let businessId = 0
let userId = 0
let customerId = 0

beforeEach(async () => {
  marketSlug = `market-${crypto.randomUUID().slice(0, 8)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: marketSlug, timezone: 'UTC' })])
  businessId = database.seed('businesses', [factory.business({ slug: 'bakery', name: 'Corner Bakery', is_partner: 1, market_id: marketId })])[0]!
  userId = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Maya', email: 'maya@demo.tipami.invalid', password: 'hash' }])[0]!
  customerId = (await customerForAccount(userId))!
})

const save = () => database.seed('favorites', [{ uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, note: '' }])
const bag = (more: Record<string, unknown> = {}) => database.seed('surplus_bags', [{
  uuid: crypto.randomUUID(), business_id: businessId, title: 'Bread bag', original_price_cents: 1200, rescue_price_cents: 400,
  quantity_total: 3, quantity_remaining: 3, pickup_start: '00:00', pickup_end: '23:59', is_active: 1,
  published_on: new Date().toISOString().slice(0, 10), created_at: sql(new Date()), ...more,
}])[0]!

describe('rescue bag notifications', () => {
  const noon = new Date('2026-12-04T12:00:00Z')
  const today = { published_on: '2026-12-04', created_at: '2026-12-04 09:00:00' }

  test('a bag on offer at a saved place reaches the people who saved it, and nobody else', async () => {
    const id = bag(today)
    expect(await surplusDropsFor(userId, 10, noon)).toEqual([])
    save()
    expect(await surplusDropsFor(userId, 10, noon)).toEqual([
      { bagId: id, title: 'Bread bag', at: new Date('2026-12-04T09:00:00Z'), placeSlug: 'bakery', placeName: 'Corner Bakery' },
    ])
  })

  test('saved place alerts follow market pauses and partner eligibility in the public listing', async () => {
    save()
    bag(today)
    const check = async (count: number) => {
      expect(await activeSurplusBags({ market: marketSlug }, noon)).toHaveLength(count)
      expect(await surplusDropsFor(userId, 10, noon)).toHaveLength(count)
    }
    await check(1)
    database.connection().query('UPDATE markets SET orders_paused = 1 WHERE slug = ?').run(marketSlug)
    await check(0)
    database.connection().query('UPDATE markets SET orders_paused = 0 WHERE slug = ?').run(marketSlug)
    database.connection().query('UPDATE businesses SET is_partner = 0 WHERE id = ?').run(businessId)
    await check(0)
  })

  test('sold out, closed and switched off bags are not announced', async () => {
    save()
    bag({ ...today, quantity_remaining: 0 })
    bag({ ...today, is_active: 0 })
    bag({ ...today, pickup_end: '11:00' })
    expect(await surplusDropsFor(userId, 10, noon)).toEqual([])
  })

  test('a recurring bag is news again on each day it is published, by the market\'s clock', async () => {
    save()
    database.connection().query('UPDATE markets SET timezone = ? WHERE slug = ?').run('America/Los_Angeles', marketSlug)
    bag({ is_recurring: 1, recurring_days: '[]', published_on: '2026-12-04', created_at: '2026-11-01 09:00:00' })
    const [drop] = await surplusDropsFor(userId, 10, new Date('2026-12-04T20:00:00Z'))
    expect(drop!.at).toEqual(new Date('2026-12-04T08:00:00Z'))
  })

  test('the inbox shows it unread once, names the place and links to it', async () => {
    save()
    bag()
    const inbox = await socialNotificationsFor(userId)
    expect(inbox.unreadCount).toBe(1)
    const [row] = notificationRows(inbox.items)
    expect(row).toMatchObject({ actorName: 'Corner Bakery', unread: true })
    expect(row!.text).toContain('Bread bag')
    expect(row!.href).toContain('bakery')
    await Bun.sleep(1100)
    await markSocialNotificationsRead(userId)
    expect((await socialNotificationsFor(userId)).unreadCount).toBe(0)
  })
})

test('an owner\'s reply is new when it was written, not when the review was', async () => {
  database.seed('business_reviews', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, rating: 5, title: 'Good', body: 'Good bread.',
    is_published: 1, owner_response: 'Thank you!', created_at: sql(hoursAgo(72)), updated_at: sql(hoursAgo(72)), owner_responded_at: hoursAgo(1).toISOString(),
  }])
  database.seed('social_notifications_read', [{ user_id: userId, last_read_at: sql(hoursAgo(2)) }])
  const inbox = await socialNotificationsFor(userId)
  expect(inbox.items[0]).toMatchObject({ kind: 'owner_reply', unread: true })
  expect(Math.abs(Date.parse(inbox.items[0]!.at) - hoursAgo(1).getTime())).toBeLessThan(5000)
})

test('a kitchen is back in Trending as soon as its pause ends', async () => {
  database.seed('products', [factory.product({ business_id: businessId, name: 'Rye loaf', price: 700, is_available: 1 })])
  const pause = (until: string | null) => database.connection().query('UPDATE businesses SET orders_paused_until = ? WHERE id = ?').run(until, businessId)
  const names = async () => (await trendingDishes({ market: marketSlug })).map(dish => dish.dishName)
  pause(new Date(Date.now() + 60_000).toISOString())
  expect(await names()).toEqual([])
  for (const over of [new Date(Date.now() - 1000).toISOString(), sql(hoursAgo(1)), null]) {
    pause(over)
    expect(await names()).toEqual(['Rye loaf'])
  }
})

test('Trending counts what was ordered lately and kept, and says no more than that', async () => {
  const [rye, bun] = database.seed('products', [
    factory.product({ business_id: businessId, name: 'Rye loaf', price: 700, is_available: 1 }),
    factory.product({ business_id: businessId, name: 'Plum bun', price: 400, is_available: 1 }),
  ])
  const order = (status: string, hours: number) => database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status, total_amount: 900, currency: 'usd', order_type: 'PICKUP', created_at: sql(hoursAgo(hours)),
  }])[0]!
  const line = (order_id: number, product_id: number) => ({ order_id, product_id, quantity: 1, price: 400 })
  database.seed('order_items', [
    line(order('DELIVERED', 2), bun!),
    ...Array.from({ length: 3 }, () => line(order('CANCELLED', 2), rye!)),
    line(order('DELIVERED', 24 * 40), rye!),
  ])
  expect(await trendingDishes({ market: marketSlug })).toMatchObject([{ dishName: 'Plum bun', mentions: 1 }])
  // Selling out is seen at once, whatever is cached.
  database.connection().query('UPDATE products SET is_available = 0 WHERE id = ?').run(bun!)
  expect(await trendingDishes({ market: marketSlug })).toMatchObject([{ dishName: 'Rye loaf', mentions: 0 }])
})

test('the guards count what is wrong without loading it', async () => {
  const stranger = database.seed('businesses', [factory.business({ slug: 'stranger', is_partner: 0 })])[0]!
  const review = (business_id: number) => ({ uuid: crypto.randomUUID(), business_id, customer_id: customerId, rating: 4, title: 'Fine', body: 'Fine.', is_published: 1 })
  const order = (business_id: number) => ({ uuid: crypto.randomUUID(), business_id, customer_id: customerId, status: 'DELIVERED', total_amount: 900, currency: 'usd', order_type: 'PICKUP' })
  const guard = async (key: string) => (await runGuards()).results.find(result => result.key === key)

  database.seed('business_reviews', [review(businessId)])
  database.seed('orders', [order(businessId)])
  expect(await guard('reviews')).toMatchObject({ ok: true, detailKey: 'clean', detailValues: { count: 0 } })
  expect(await guard('orders')).toMatchObject({ ok: true, detailKey: 'clean', detailValues: { count: 0 } })
  expect(await guard('contact')).toMatchObject({ ok: true, detailKey: 'reserved', detailValues: { count: 1 } })

  database.seed('business_reviews', [review(stranger)])
  database.seed('orders', [order(stranger), order(stranger)])
  database.seed('customers', [{ uuid: crypto.randomUUID(), name: 'Real', email: 'someone@gmx.de', phone: '', avatar: '' }])
  expect(await guard('reviews')).toMatchObject({ ok: false, detailKey: 'attached', detailValues: { count: 1 } })
  expect(await guard('orders')).toMatchObject({ ok: false, detailKey: 'placed', detailValues: { count: 2 } })
  expect(await guard('contact')).toMatchObject({ ok: false, detailKey: 'reachable', detailValues: { count: 1 } })
})

test('finding a customer by account uses an index', () => {
  const explain = database.connection().prepare('EXPLAIN QUERY PLAN SELECT * FROM customers WHERE user_id = 1')
  const plan = explain.all() as Array<{ detail: string }>
  // Left open, it holds the snapshot and the next test cannot write.
  explain.finalize()
  expect(plan.map(step => step.detail).join()).toContain('customers_user_id_index')
})

test('old errors, placement keys and settled attempts go; recent and open ones stay', async () => {
  const now = new Date('2026-12-22T12:00:00Z')
  const old = '2026-09-01 12:00:00'
  const recent = '2026-12-01 12:00:00'
  database.seed('errors', [old, recent].map(created_at => ({ type: 'Error', message: created_at, created_at })))
  const orders = database.seed('orders', [old, recent].map(created_at => ({ uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED', total_amount: 900, currency: 'usd', order_type: 'PICKUP', created_at })))
  database.seed('order_idempotency', [{ idempotency_key: 'a', order_id: orders[0], created_at: old }, { idempotency_key: 'b', order_id: orders[1], created_at: recent }])
  const attempt = (key_hash: string, status: string, created_at: string) => ({ key_hash, customer_id: customerId, request_fingerprint: 'f', status, created_at })
  database.seed('checkout_attempts', [attempt('placed', 'placed', old), attempt('failed', 'failed', old), attempt('open', 'created', old), attempt('new', 'placed', recent)])

  expect(await pruneOldRecords(now)).toEqual({ errors: 1, order_idempotency: 1, checkout_attempts: 2 })
  const left = (table: string, column: string) => (database.connection().query(`SELECT ${column} AS value FROM ${table} ORDER BY id`).all() as Array<{ value: string }>).map(row => row.value)
  expect(left('errors', 'message')).toEqual([recent])
  expect(left('order_idempotency', 'idempotency_key')).toEqual(['b'])
  expect(left('checkout_attempts', 'key_hash')).toEqual(['open', 'new'])
  expect(left('orders', 'id')).toHaveLength(2)
  expect(await pruneOldRecords(now)).toEqual({})
})

describe('the map tile cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'tipami-trim-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('drops its oldest tiles once it is over its size', async () => {
    mkdirSync(join(root, '14/1'), { recursive: true })
    for (let tile = 0; tile < 12; tile++) {
      const path = join(root, `14/1/${tile}.pbf`)
      writeFileSync(path, 'tile')
      utimesSync(path, 1000 + tile, 1000 + tile)
    }
    expect(await trimTileCache(root, 12)).toBe(12)
    expect(await trimTileCache(root, 10)).toBe(9)
    expect(readdirSync(join(root, '14/1'))).toHaveLength(9)
    expect([0, 2, 3, 11].map(tile => existsSync(join(root, `14/1/${tile}.pbf`)))).toEqual([false, false, true, true])
    expect(await trimTileCache(join(root, 'missing'), 10)).toBe(0)
  })
})

test('a place page downloads the map library only when a map is needed', () => {
  const page = readFileSync('resources/views/places/[slug].stx', 'utf8')
  expect(page).toContain(`import('../../lib/place-maps')`)
  expect(page.split('\n').filter(line => line.trimStart().startsWith('import {') && /pin-map|place-maps/.test(line))).toEqual([])
  expect(readFileSync('resources/functions/place-page.ts', 'utf8')).not.toContain('ts-maps')
})
