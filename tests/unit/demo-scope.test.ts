import { afterEach, describe, expect, test } from 'bun:test'
import { env } from '@stacksjs/env'
import type { Viewer } from '../../app/Actions/Account/access'
import type { DemoRef } from '../../app/Actions/Account/demo-scope'
import { demoBusinessIds, demoCourierIds, demoOnly, mayActOn, partyRef } from '../../app/Actions/Account/demo-scope'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

const demoOperator: Viewer = { id: 1, name: 'Demo', email: 'operator@tipami.test', roles: ['demo-operator'], teams: [] }
const admin: Viewer = { id: 2, name: 'Admin', email: 'admin@example.invalid', roles: ['admin'], teams: [] }
const both: Viewer = { ...admin, roles: ['admin', 'demo-operator'] }

const previousMode = env.TIPAMI_STRIPE_MODE
afterEach(() => {
  env.TIPAMI_STRIPE_MODE = previousMode as never
})

const stopAt = () => ({ uuid: crypto.randomUUID(), type: 'dropoff', sequence: 1, address: '1 Main', latitude: 34.02, longitude: -118.49, status: 'pending' })

/**
 * One of everything the operations screens list, twice: once at a business
 * the seed invented (`aster-and-ash`) and once at a real one.
 */
function world() {
  const [marketId] = database.seed('markets', [factory.market()])
  const kinds = {} as Record<'real' | 'demo', Record<string, number>>

  for (const [side, slug] of [['real', 'a-real-kitchen'], ['demo', 'aster-and-ash']] as const) {
    const [business] = database.seed('businesses', [factory.business({ slug, name: slug, is_partner: 1, market_id: marketId })])
    const [user] = database.seed('users', [{ uuid: crypto.randomUUID(), name: `${side} buyer`, email: `${side}-buyer@example.invalid`, password: 'x' }])
    const [customer] = database.seed('customers', [{ uuid: crypto.randomUUID(), user_id: user, name: `${side} buyer`, email: `${side}-buyer@example.invalid`, phone: '', avatar: '' }])
    const [order] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: business, customer_id: customer, status: 'SHIPPED', order_type: 'DELIVERY',
      total_amount: 1000, currency: 'eur', tracking_token: crypto.randomUUID().replaceAll('-', ''),
    }])
    const [courierUser] = database.seed('users', [{
      uuid: crypto.randomUUID(), name: `${side} courier`, password: 'x',
      email: side === 'demo' ? 'rider@tipami.test' : 'rider@example.com',
    }])
    const [courier] = database.seed('couriers', [factory.courier({ name: `${side} courier`, user_id: courierUser })])
    const [route] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(), courier: `${side} courier`, courier_id: courier, vehicle: 'Bike', stops: 1, delivery_time: 15,
      total_distance: 2, last_active: Date.now(), status: 'planned',
    }])
    const [stop] = database.seed('delivery_stops', [{ ...stopAt(), delivery_route_id: route, order_id: order }])
    const [cancellation] = database.seed('delivery_cancellations', [{ uuid: crypto.randomUUID(), order_id: order, source: 'kitchen', payment_state: 'review' }])
    const [issue] = database.seed('order_issues', [{
      uuid: crypto.randomUUID(), order_id: order, customer_id: customer, status: 'needs_review', category: 'missing_item',
      resolution_type: 'pending_review', requested_cents: 500, approved_cents: 0, affected_items_json: '[]',
    }])
    const [group] = database.seed('group_orders', [{
      uuid: crypto.randomUUID(), code: crypto.randomUUID().replaceAll('-', '').slice(0, 24), business_id: business, customer_id: customer,
      host_name: 'Host', status: 'open', payment_mode: 'host',
    }])
    const [review] = database.seed('business_reviews', [{
      uuid: crypto.randomUUID(), business_id: business, customer_id: customer, rating: 1, title: 'Cold', body: 'Cold soup', is_published: 1,
    }])
    const [flag] = database.seed('review_flags', [{ uuid: crypto.randomUUID(), business_review_id: review, customer_id: customer, reason: 'spam' }])
    const [table] = database.seed('tables', [{ uuid: crypto.randomUUID(), business_id: business, label: '1', seats: 2, qr_token: crypto.randomUUID(), is_active: 1 }])
    const [tab] = database.seed('tabs', [{ uuid: crypto.randomUUID(), business_id: business, table_id: table, status: 'closed', total_cents: 1200, paid_cents: 1200 }])
    const [share] = database.seed('dine_tab_shares', [{ tab_id: tab, share_number: 1, amount_cents: 1200, currency: 'eur', paid_at: Date.now() }])
    const [dineRefund] = database.seed('dine_share_refunds', [{
      uuid: crypto.randomUUID(), dine_tab_share_id: share, user_id: user, state: 'review', amount_cents: 1200, currency: 'eur', requested_at: 1,
    }])
    const [claim] = database.seed('claims', [{
      uuid: crypto.randomUUID(), business_id: business, status: 'pending', claimant_name: 'Owner', message: '',
      claimant_email: side === 'demo' ? 'owner@example.invalid' : 'owner@a-real-kitchen.de',
    }])

    kinds[side] = { business, order, courier, route, stop, cancellation, issue, group, review, flag, dineRefund, claim }
  }

  return kinds
}

const KINDS = ['business', 'order', 'courier', 'route', 'stop', 'cancellation', 'issue', 'group', 'review', 'flag', 'dineRefund', 'claim'] as const

function ref(kind: typeof KINDS[number], id: number): DemoRef {
  return { [kind]: id } as DemoRef
}

describe('what the public demo operator may reach', () => {
  test('acts on the demo\'s own row of every kind and on no real one', async () => {
    const kinds = world()
    for (const kind of KINDS) {
      expect({ kind, demo: await mayActOn(demoOperator, ref(kind, kinds.demo![kind]!)) }).toEqual({ kind, demo: true })
      expect({ kind, real: await mayActOn(demoOperator, ref(kind, kinds.real![kind]!)) }).toEqual({ kind, real: false })
      expect({ kind, admin: await mayActOn(admin, ref(kind, kinds.real![kind]!)) }).toEqual({ kind, admin: true })
    }
    expect(await mayActOn(demoOperator, { listing: 'aster-and-ash' })).toBe(true)
    expect(await mayActOn(demoOperator, { listing: 'a-real-kitchen' })).toBe(false)
  })

  test('lists only the demo\'s own rows of every kind, and every row for anybody else', async () => {
    const kinds = world()
    for (const kind of KINDS) {
      const rows = [{ id: kinds.real![kind]! }, { id: kinds.demo![kind]! }, { id: 999_999 }]
      expect({ kind, rows: await demoOnly(demoOperator, rows, row => ref(kind, row.id)) }).toEqual({ kind, rows: [{ id: kinds.demo![kind]! }] })
      expect(await demoOnly(admin, rows, row => ref(kind, row.id))).toEqual(rows)
      expect(await demoOnly(both, rows, row => ref(kind, row.id))).toEqual(rows)
    }
    expect(await demoOnly(demoOperator, [{ slug: 'a-real-kitchen' }, { slug: 'aster-and-ash' }], row => ({ listing: row.slug })))
      .toEqual([{ slug: 'aster-and-ash' }])
  })

  test('a route is the demo\'s only while every order on it is', async () => {
    const kinds = world()
    database.seed('delivery_stops', [{ ...stopAt(), delivery_route_id: kinds.demo!.route, order_id: kinds.real!.order, sequence: 2 }])
    expect(await mayActOn(demoOperator, { route: kinds.demo!.route! })).toBe(false)
    const [empty] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(), courier: 'Nobody', vehicle: 'Bike', stops: 0, delivery_time: 0, total_distance: 0, last_active: Date.now(), status: 'planned',
    }])
    expect(await mayActOn(demoOperator, { route: empty! })).toBe(false)
  })

  test('a missing target is the caller\'s own not-found, and nobody\'s data is refused', async () => {
    expect(await mayActOn(demoOperator, { order: 424242 })).toBe(true)
    expect(await mayActOn(demoOperator, null)).toBe(false)
    expect(await mayActOn(admin, null)).toBe(true)
    expect(partyRef('platform', 0)).toBeNull()
    expect(partyRef('tax', 0)).toBeNull()
    expect(partyRef('courier', 0)).toBeNull()
    expect(partyRef('business', 3)).toEqual({ business: 3 })
  })

  test('moves no money at all while payments are live, even the demo\'s', async () => {
    const kinds = world()
    env.TIPAMI_STRIPE_MODE = 'live' as never
    expect(await mayActOn(demoOperator, { order: kinds.demo!.order!, money: true })).toBe(false)
    expect(await mayActOn(demoOperator, { order: kinds.demo!.order! })).toBe(true)
    expect(await mayActOn(admin, { order: kinds.real!.order!, money: true })).toBe(true)
  })

  test('names the demo\'s businesses and couriers for a confined viewer only', async () => {
    const kinds = world()
    expect([...await demoBusinessIds(demoOperator) ?? []]).toEqual([kinds.demo!.business])
    expect([...await demoCourierIds(demoOperator) ?? []]).toEqual([kinds.demo!.courier])
    expect(await demoBusinessIds(admin)).toBeNull()
    expect(await demoCourierIds(admin)).toBeNull()
  })
})
