import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  configureSearchHqRuntime,
  CULINARY_SYNONYMS,
  DISHES_COLLECTION,
  isSearchHqConfigured,
  PLACES_COLLECTION,
  searchBusinessIdsViaSearchHq,
  searchTypeaheadViaSearchHq,
  syncSearchHqDish,
  syncSearchHqPlace,
} from '../../app/Actions/Search/searchhq'
import { factory, refreshDatabase } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'

const database = refreshDatabase()

describe('SearchHQ pool integration', () => {
  let fetchSpy: ReturnType<typeof spyOn> | undefined

  afterEach(() => {
    fetchSpy?.mockRestore()
    fetchSpy = undefined
    configureSearchHqRuntime(null)
  })

  test('returns null cleanly when SearchHQ is not configured', async () => {
    configureSearchHqRuntime({ poolUrl: '', ingestKey: '', readKey: '' })
    expect(isSearchHqConfigured()).toBe(false)
    expect(await searchTypeaheadViaSearchHq('pizza')).toBeNull()
    expect(await searchBusinessIdsViaSearchHq('pizza')).toBeNull()
  })

  test('queries SearchHQ place and dish collections with typo tolerance and market filter', async () => {
    configureSearchHqRuntime({
      poolUrl: 'https://pool.searchhq.test',
      ingestKey: 'shq_ingest_test',
      readKey: 'shq_read_test',
    })

    const calls: Array<{ url: string, auth: string | null, body: Record<string, unknown> }> = []
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      calls.push({ url, auth: headers.get('Authorization'), body })

      if (url.includes(`/v1/collections/${PLACES_COLLECTION}/search`)) {
        return Response.json({
          found: 1,
          hits: [{
            document: {
              id: '7',
              business_id: 7,
              slug: 'nonna-pia',
              name: 'Nonna Pia',
              cuisine: 'Italian, Pizza',
              city: 'Los Angeles',
              rating_average: 4.9,
              icon: 'pizza-01',
            },
          }],
        })
      }

      if (url.includes(`/v1/collections/${DISHES_COLLECTION}/search`)) {
        return Response.json({
          found: 1,
          hits: [{
            document: {
              id: '42',
              product_id: 42,
              business_id: 7,
              category_id: 3,
              name: 'Margherita Pizza',
              business_slug: 'nonna-pia',
              business_name: 'Nonna Pia',
              price_cents: 1650,
              currency: 'usd',
            },
          }],
        })
      }

      return Response.json({}, { status: 404 })
    }) as unknown as typeof fetch)

    const result = await searchTypeaheadViaSearchHq('piza', { market: 'la', limit: 5 })
    expect(result).not.toBeNull()
    expect(result?.places).toHaveLength(1)
    expect(result?.places[0]?.slug).toBe('nonna-pia')
    expect(result?.dishes).toHaveLength(1)
    expect(result?.dishes[0]?.name).toBe('Margherita Pizza')

    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.auth).toBe('Bearer shq_read_test')
      expect(call.body.typos).toBe(1)
      expect(call.body.filter).toBe('market_slug = "la"')
    }

    const ids = await searchBusinessIdsViaSearchHq('piza')
    expect(ids?.has(7)).toBe(true)
  })

  test('falls back cleanly (returns null) when SearchHQ pool returns 503', async () => {
    configureSearchHqRuntime({
      poolUrl: 'https://pool.searchhq.test',
      ingestKey: 'shq_ingest_test',
      readKey: 'shq_read_test',
    })
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({ error: { message: 'unavailable' } }, { status: 503 })) as unknown as typeof fetch)

    expect(await searchTypeaheadViaSearchHq('pizza')).toBeNull()
    expect(await searchBusinessIdsViaSearchHq('pizza')).toBeNull()
  })

  test('exports multilingual EN/DE/NL culinary synonym groups and skips incremental sync when unwritable', async () => {
    expect(CULINARY_SYNONYMS.length).toBeGreaterThanOrEqual(10)
    expect(CULINARY_SYNONYMS.some(rule => rule.synonyms.includes('pommes') && rule.synonyms.includes('fries'))).toBe(true)
    expect(CULINARY_SYNONYMS.some(rule => rule.synonyms.includes('bakkerij') && rule.synonyms.includes('bakery'))).toBe(true)

    configureSearchHqRuntime({ poolUrl: '', ingestKey: '', readKey: '' })
    expect(await syncSearchHqDish(999999)).toBe('skipped')
  })

  test('incremental dish sync upserts active partner dishes and deletes unavailable/archived dishes', async () => {
    configureSearchHqRuntime({
      poolUrl: 'https://pool.searchhq.test',
      ingestKey: 'shq_ingest_test',
      readKey: 'shq_read_test',
    })

    const { businessId } = seedMarketAndBusiness(database, 'nonna-pia')
    const [activeDishId] = database.seed('products', [factory.product({ business_id: businessId, name: 'Truffle Pasta', is_available: 1 })])
    const [hiddenDishId] = database.seed('products', [factory.product({ business_id: businessId, name: 'Sold Out Soup', is_available: 0 })])

    const requests: Array<{ method: string, url: string, body: string }> = []
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        method: init?.method ?? 'GET',
        url: String(input),
        body: typeof init?.body === 'string' ? init.body : '',
      })
      return Response.json({ put: 1, deleted: true }, { status: 200 })
    }) as unknown as typeof fetch)

    const upsertOutcome = await syncSearchHqDish(Number(activeDishId))
    expect(upsertOutcome).toBe('upserted')
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.url).toContain(`/v1/collections/${DISHES_COLLECTION}/documents`)
    expect(requests[0]?.body).toContain('Truffle Pasta')

    const deleteOutcome = await syncSearchHqDish(Number(hiddenDishId))
    expect(deleteOutcome).toBe('deleted')
    expect(requests[1]?.method).toBe('DELETE')
    expect(requests[1]?.url).toContain(`/v1/collections/${DISHES_COLLECTION}/documents/${hiddenDishId}`)
  })

  test('deduplicates repeated dish hits per restaurant and syncs places incrementally', async () => {
    configureSearchHqRuntime({
      poolUrl: 'https://pool.searchhq.test',
      ingestKey: 'shq_ingest_test',
      readKey: 'shq_read_test',
    })

    const { businessId } = seedMarketAndBusiness(database, 'kaffeehaus-nordbahn')

    const requests: Array<{ method: string, url: string }> = []
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      requests.push({ method: init?.method ?? 'GET', url })
      if (url.includes(`/v1/collections/${PLACES_COLLECTION}/search`)) {
        return Response.json({ found: 0, hits: [] })
      }
      if (url.includes(`/v1/collections/${DISHES_COLLECTION}/search`)) {
        return Response.json({
          found: 3,
          hits: [
            { document: { id: '1', product_id: 1, business_id: businessId, category_id: 1, name: 'Espresso', business_slug: 'kaffeehaus-nordbahn', business_name: 'Kaffeehaus Nordbahn', price_cents: 250, currency: 'eur' } },
            { document: { id: '2', product_id: 2, business_id: businessId, category_id: 2, name: 'Espresso', business_slug: 'kaffeehaus-nordbahn', business_name: 'Kaffeehaus Nordbahn', price_cents: 250, currency: 'eur' } },
            { document: { id: '3', product_id: 3, business_id: businessId, category_id: 1, name: 'Cappuccino', business_slug: 'kaffeehaus-nordbahn', business_name: 'Kaffeehaus Nordbahn', price_cents: 350, currency: 'eur' } },
          ],
        })
      }
      return Response.json({ put: 1, deleted: true }, { status: 200 })
    }) as unknown as typeof fetch)

    const result = await searchTypeaheadViaSearchHq('kaffee', { limit: 5 })
    expect(result?.dishes.map(d => d.name)).toEqual(['Espresso', 'Cappuccino'])

    expect(await syncSearchHqPlace(businessId)).toBe('upserted')
    expect(await syncSearchHqPlace(999999999)).toBe('deleted')
    expect(requests.some(r => r.method === 'POST' && r.url.includes(`/v1/collections/${PLACES_COLLECTION}/documents`))).toBe(true)
    expect(requests.some(r => r.method === 'DELETE' && r.url.includes(`/v1/collections/${PLACES_COLLECTION}/documents/999999999`))).toBe(true)
  })
})
