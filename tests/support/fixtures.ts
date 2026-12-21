import type { TestDatabase } from './database'
import { db } from '@stacksjs/database/runtime'
import { customerForAccount } from '../../app/Actions/Visitor/identity'
import { factory } from './database'

/**
 * Rows several domain test files arrange the same way. Each takes the file's
 * own database (from `refreshDatabase()`), so a fixture never reaches a
 * connection the file did not open.
 */

/** A partner business in a US market of its own, with tax, so prices and currencies resolve. */
export function seedMarketAndBusiness(database: TestDatabase, slug: string, business: Record<string, unknown> = {}): { marketId: number, businessId: number } {
  const [marketId] = database.seed('markets', [factory.market({ slug: `mkt-${slug}`, currency: 'usd', country_code: 'US', default_tax_rate: 9.5 })])
  const [businessId] = database.seed('businesses', [factory.business({ slug, name: `Biz ${slug}`, market_id: marketId, is_partner: 1, ...business })])
  return { marketId: Number(marketId), businessId: Number(businessId) }
}

/** An account, by email. */
export async function seedUser(email: string, name = 'Tester'): Promise<number> {
  const row = await db.insertInto('users').values({
    uuid: crypto.randomUUID(),
    name,
    email,
    password: 'x',
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}

/** A buyer, linked to an account when one is given. */
export async function seedCustomer(email: string, userId: number | null = null, name = 'Buyer'): Promise<number> {
  const row = await db.insertInto('customers').values({
    uuid: crypto.randomUUID(),
    user_id: userId,
    name,
    email,
    phone: '',
    avatar: '',
    total_spent: 0,
    last_order: '',
    status: 'Active',
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}

/** Delivered orders that each earn a punch-card stamp. */
export function deliveredOrders(database: TestDatabase, businessId: number, customerId: number, count: number): number[] {
  return database.seed('orders', Array.from({ length: count }, () => ({
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, order_type: 'PICKUP',
    status: 'DELIVERED', currency: 'eur', subtotal_cents: 2400, total_amount: 2400,
  })))
}

/** Three Wuppertal places in a euro market of their own, and a signed-up buyer. */
export async function seedKitchens(database: TestDatabase) {
  const marketSlug = `nrw-${Math.random().toString(36).slice(2, 8)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: marketSlug, currency: 'eur' })])
  const [osteriaId, bakeryId, quietId] = database.seed('businesses', [
    factory.business({ slug: 'osteria-wupper', name: 'Osteria Wupper', type: 'restaurant', cuisine: 'Italian, Pasta', city: 'Wuppertal', is_partner: 1, market_id: marketId, rating_average: 4.8, rating_count: 12 }),
    factory.business({ slug: 'baeckerei-morgenrot', name: 'Bäckerei Morgenrot', type: 'bakery', cuisine: 'Bakery', city: 'Wuppertal', is_partner: 1, market_id: marketId, rating_average: 4.4, rating_count: 3 }),
    factory.business({ slug: 'quiet-cafe', name: 'Quiet Cafe', type: 'cafe', cuisine: 'Coffee', city: 'Wuppertal', is_partner: 1, market_id: marketId, rating_average: 3.9, rating_count: 2 }),
  ])
  const [userId] = database.seed('users', [
    { uuid: crypto.randomUUID(), name: 'Lukas Meyer', email: 'lukas@demo.tipami.invalid', password: 'hash' },
  ])
  const customerId = await customerForAccount(userId!)
  return {
    marketSlug,
    osteriaId: osteriaId!,
    bakeryId: bakeryId!,
    quietId: quietId!,
    userId: userId!,
    customerId: customerId!,
  }
}
