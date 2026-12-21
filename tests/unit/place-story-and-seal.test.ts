import { describe, expect, test } from 'bun:test'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { businessBySlug, isLocalsRecommended, searchBusinesses } from '../../app/Actions/Business/search'
import { saveBusinessStory } from '../../app/Actions/Merchant/story'
import { refreshDatabase } from '../support/database'
import { seedKitchens } from '../support/fixtures'

/** A restaurant's story on its page, and the Locals Choice Seal. */

const database = refreshDatabase()

describe('a place’s story and its seal', () => {
  test('restaurant story saves owner profile, team photo, and favorite dish into placeViewModel', async () => {
    await seedKitchens(database)
    const saved = await saveBusinessStory('osteria-wupper', {
      ownerName: 'Luca & Chiara Conti',
      headline: 'Familienküche an der Wupper',
      body: 'Jeden Morgen frisch gezogener Pastateig.',
      teamPhotoUrl: 'https://tipami.org/images/editorial/hero-feast.jpg',
      favoriteDish: 'Tagliatelle al Ragù',
    })
    expect(saved.ok).toBe(true)

    const found = await businessBySlug('osteria-wupper')
    expect(found?.story?.ownerName).toBe('Luca & Chiara Conti')
    expect(found?.story?.favoriteDish).toBe('Tagliatelle al Ragù')

    const vm = placeViewModel(found, 'de')
    expect(vm.story?.headline).toBe('Familienküche an der Wupper')
    expect(vm.story?.favoriteDish).toBe('Tagliatelle al Ragù')
  })

  test('Locals Choice Seal triggers on repeated 5-star reviews or high local average and filters in search', async () => {
    const world = await seedKitchens(database)
    expect(isLocalsRecommended(3, 4.3, 4)).toBe(true)
    expect(isLocalsRecommended(0, 4.8, 10)).toBe(true)
    expect(isLocalsRecommended(1, 3.9, 2)).toBe(false)

    // Give bakery 3 five-star reviews so it earns the seal too
    database.seed('business_reviews', [
      { uuid: crypto.randomUUID(), business_id: world.bakeryId, customer_id: world.customerId, rating: 5, title: 'Top', body: 'Bestes Brot.', is_published: 1, created_at: '2026-12-01 10:00:00' },
      { uuid: crypto.randomUUID(), business_id: world.bakeryId, customer_id: world.customerId, rating: 5, title: 'Super', body: 'Knusprig.', is_published: 1, created_at: '2026-12-02 10:00:00' },
      { uuid: crypto.randomUUID(), business_id: world.bakeryId, customer_id: world.customerId, rating: 5, title: 'Liebe', body: 'Immer frisch.', is_published: 1, created_at: '2026-12-03 10:00:00' },
    ])

    const locals = await searchBusinesses({ localsOnly: true })
    const slugs = locals.map(b => b.slug)
    expect(slugs).toContain('osteria-wupper')
    expect(slugs).toContain('baeckerei-morgenrot')
    expect(slugs).not.toContain('quiet-cafe')
  })
})
