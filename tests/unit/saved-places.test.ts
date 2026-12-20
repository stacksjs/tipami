import { describe, expect, test } from 'bun:test'
import { accountState } from '../../app/Actions/Account/session'
import { favoritesFor, savedCount, savedSlugs, toggleFavorite } from '../../app/Actions/Favorite/favorites'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })
const GUEST = 'savedplacesguestfixture01'

function seedPlaces() {
  const [marketId] = database.seed('markets', [factory.market({ currency: 'eur' })])
  database.seed('businesses', ['first-place', 'second-place', 'third-place', 'closed-place'].map((slug, index) => factory.business({
    slug, name: `Place ${index + 1}`, market_id: marketId, is_partner: index === 0 ? 1 : 0,
  })))
}

describe('saved places', () => {
  test('are listed newest first with their business, once each, and without closed listings', async () => {
    seedPlaces()
    for (const slug of ['first-place', 'second-place', 'closed-place', 'third-place'])
      expect((await toggleFavorite(slug, GUEST)).saved).toBe(true)
    database.connection().query("UPDATE businesses SET deleted_at = '2026-12-01 10:00:00' WHERE slug = 'closed-place'").run()

    // The same place saved again from another of this person's customer rows
    // (a guest browser later linked to the account) is listed once.
    const [userId] = database.seed('users', [{ name: 'Saver', email: 'saver@example.invalid', password: 'x', uuid: crypto.randomUUID() }])
    database.connection().query('UPDATE customers SET user_id = ?').run(userId)
    const [otherRow] = database.seed('customers', [{
      uuid: crypto.randomUUID(), name: 'Saver', email: 'saver-other@example.invalid', phone: '', total_spent: 0, last_order: '', status: 'Active', avatar: '', user_id: userId,
    }])
    const second = Number(database.connection().query("SELECT id FROM businesses WHERE slug = 'second-place'").get()!.id)
    database.seed('favorites', [{ uuid: crypto.randomUUID(), business_id: second, customer_id: otherRow, note: '' }])

    const places = await favoritesFor(GUEST, userId)
    expect(places.map(place => place.slug)).toEqual(['second-place', 'third-place', 'first-place'])
    expect(places[2]).toMatchObject({ name: 'Place 1', currency: 'eur', isPartner: true })
    expect(places[2]!.iconClass).toStartWith('i-hugeicons-')
    expect(await savedSlugs(GUEST, userId)).toEqual(['second-place', 'third-place', 'first-place'])
    expect(await savedCount(GUEST, userId)).toBe(3)

    // A stranger's browser has nothing saved, and asking creates no customer for it.
    const customers = Number(database.connection().query('SELECT COUNT(*) AS total FROM customers').get()!.total)
    expect(await favoritesFor('savedplacesstranger00001')).toEqual([])
    expect(await savedSlugs('savedplacesstranger00001')).toEqual([])
    expect(Number(database.connection().query('SELECT COUNT(*) AS total FROM customers').get()!.total)).toBe(customers)
  })

  test('the account summary counts what a browser would carry over', async () => {
    seedPlaces()
    expect((await accountState(null, GUEST)).carries).toEqual({ saved: 0, orders: 0, reviews: 0, shares: 0 })

    await toggleFavorite('first-place', GUEST)
    await toggleFavorite('second-place', GUEST)
    const customerId = Number(database.connection().query('SELECT id FROM customers').get()!.id)
    const businessId = Number(database.connection().query("SELECT id FROM businesses WHERE slug = 'first-place'").get()!.id)
    database.seed('orders', [1, 2, 3].map(() => ({ business_id: businessId, customer_id: customerId, status: 'DELIVERED', order_type: 'PICKUP', total_amount: 1000 })))
    database.seed('business_reviews', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, rating: 5, title: '', body: 'A fine place for lunch on a weekday.',
      dishes: '', owner_response: '', helpful_count: 0, is_published: 1,
    }])

    expect((await accountState(null, GUEST)).carries).toEqual({ saved: 2, orders: 3, reviews: 1, shares: 0 })
  })
})
