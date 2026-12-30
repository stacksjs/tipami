import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  configureSearchHqRuntime,
  DISHES_COLLECTION,
  isSearchHqConfigured,
  PLACES_COLLECTION,
  searchBusinessIdsViaSearchHq,
  searchTypeaheadViaSearchHq,
} from '../../app/Actions/Search/searchhq'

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
})
