import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { indexableDishById, indexableDishes, indexableDishesForBusiness, indexablePlaceById, indexablePlaces } from '../../Queries/Search/searchhq'
import { visualFor } from '../Business/identity'

/**
 * SearchHQ (`https://pool.searchhq.org`, built on zig-search) integration for
 * Tipami's instant typeahead and typo-tolerant directory discovery.
 *
 * When `SEARCHHQ_KEY` / `SEARCHHQ_READ_KEY` is configured, searches hit the
 * SearchHQ pool directly with typo tolerance (`typos: 1`) and bounded timeouts.
 * If SearchHQ is not configured or temporarily unreachable, callers fall back
 * cleanly to SQLite so development, offline runs, and tests always succeed.
 */

export const PLACES_COLLECTION = 'tipami_places'
export const DISHES_COLLECTION = 'tipami_dishes'

/** Multilingual EN / DE / NL culinary synonyms synced to SearchHQ collections. */
export const CULINARY_SYNONYMS: ReadonlyArray<{ id: string, synonyms: string[] }> = [
  { id: 'fries', synonyms: ['fries', 'pommes', 'friet', 'frietjes', 'chips'] },
  { id: 'doner', synonyms: ['doner', 'doener', 'döner', 'kebab', 'kebap', 'shawarma', 'shoarma'] },
  { id: 'sandwich', synonyms: ['sandwich', 'broodje', 'belegtes brot', 'sub', 'panini'] },
  { id: 'burger', synonyms: ['burger', 'hamburger', 'cheeseburger'] },
  { id: 'vegetarian', synonyms: ['vegetarian', 'veggie', 'vegetarisch', 'meatless'] },
  { id: 'vegan', synonyms: ['vegan', 'plant-based', 'plant based', 'pflanzlich', 'plantaardig'] },
  { id: 'gluten-free', synonyms: ['gluten-free', 'gluten free', 'gf', 'glutenfrei', 'glutenvrij'] },
  { id: 'coffee', synonyms: ['coffee', 'kaffee', 'koffie', 'espresso', 'cafe'] },
  { id: 'bakery', synonyms: ['bakery', 'bäckerei', 'baeckerei', 'bakkerij', 'bread', 'brot', 'brood'] },
  { id: 'ice-cream', synonyms: ['ice cream', 'gelato', 'eis', 'ijs', 'eisdiele'] },
  { id: 'boba', synonyms: ['boba', 'bubble tea', 'milk tea'] },
  { id: 'noodles', synonyms: ['noodles', 'ramen', 'udon', 'pho', 'nudeln', 'noedels'] },
  { id: 'salad', synonyms: ['salad', 'salat', 'salade', 'bowl'] },
  { id: 'breakfast', synonyms: ['breakfast', 'brunch', 'frühstück', 'fruehstueck', 'ontbijt'] },
]

const SEARCH_TIMEOUT_MS = 800
const SYNC_TIMEOUT_MS = 15_000
const INCREMENTAL_TIMEOUT_MS = 3_000
const SYNC_BATCH_SIZE = 400
const SAFE_MARKET_SLUG = /^[a-z0-9-]{1,64}$/

export interface SearchHqRuntime {
  poolUrl: string
  ingestKey: string
  readKey: string
}

let runtimeOverride: SearchHqRuntime | null = null

export function configureSearchHqRuntime(override: SearchHqRuntime | null): void {
  runtimeOverride = override
}

export function getSearchHqRuntime(): SearchHqRuntime {
  if (runtimeOverride)
    return runtimeOverride
  const searchhq = (config.services as Record<string, Record<string, unknown>> | undefined)?.searchhq
  const zig = (config.searchEngine as Record<string, Record<string, unknown>> | undefined)?.zigSearch
  const ingestKey = String(searchhq?.key || zig?.apiKey || '').trim()
  const readKey = String(searchhq?.readKey || ingestKey).trim()
  const rawPoolUrl = String(zig?.url || '').trim()
  const poolUrl = (rawPoolUrl || (ingestKey || readKey ? 'https://pool.searchhq.org' : '')).replace(/\/+$/, '')
  return { poolUrl, ingestKey, readKey }
}

export function isSearchHqConfigured(): boolean {
  const rt = getSearchHqRuntime()
  return Boolean(rt.poolUrl && (rt.readKey || rt.ingestKey))
}

export function isSearchHqWritable(): boolean {
  const rt = getSearchHqRuntime()
  return Boolean(rt.poolUrl && rt.ingestKey)
}

function marketFilter(market?: string): string | undefined {
  const cleaned = String(market ?? '').trim().toLowerCase()
  if (!cleaned || !SAFE_MARKET_SLUG.test(cleaned))
    return undefined
  return `market_slug = "${cleaned}"`
}

async function poolRequest(
  path: string,
  init: RequestInit & { apiKey: string, timeoutMs?: number },
): Promise<Response> {
  const { poolUrl } = getSearchHqRuntime()
  const { apiKey, timeoutMs = SEARCH_TIMEOUT_MS, ...rest } = init
  const headers = new Headers(rest.headers)
  headers.set('Authorization', `Bearer ${apiKey}`)
  if (!headers.has('Content-Type') && rest.body !== undefined)
    headers.set('Content-Type', 'application/json')
  return await fetch(`${poolUrl}${path}`, {
    ...rest,
    headers,
    signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
  })
}

async function ensureCollection(
  apiKey: string,
  name: string,
  schema: { id: string, fields: string[], columns: Array<{ name: string, type: 'int' | 'float' | 'keyword' | 'geo' }> },
): Promise<void> {
  const res = await poolRequest(`/v1/collections/${encodeURIComponent(name)}`, {
    method: 'PUT',
    apiKey,
    timeoutMs: SYNC_TIMEOUT_MS,
    body: JSON.stringify({
      id: schema.id,
      fields: schema.fields,
      text: { stem: 'english' },
      columns: schema.columns,
    }),
  })
  // 200/201 created, 409 already exists.
  if (!res.ok && res.status !== 409) {
    const body = await res.text().catch(() => '')
    throw new Error(`SearchHQ collection "${name}" returned ${res.status}: ${body}`)
  }
}

async function upsertBatch(apiKey: string, collection: string, docs: Array<Record<string, unknown>>): Promise<number> {
  let put = 0
  for (let i = 0; i < docs.length; i += SYNC_BATCH_SIZE) {
    const slice = docs.slice(i, i + SYNC_BATCH_SIZE)
    const body = `${slice.map(doc => JSON.stringify(doc)).join('\n')}\n`
    const res = await poolRequest(`/v1/collections/${encodeURIComponent(collection)}/documents`, {
      method: 'POST',
      apiKey,
      timeoutMs: SYNC_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/x-ndjson' },
      body,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`SearchHQ upsert "${collection}" failed (${res.status}): ${text}`)
    }
    const json = await res.json().catch(() => ({})) as { put?: number }
    put += typeof json.put === 'number' ? json.put : slice.length
  }
  return put
}

function placeDocFromRow(row: Record<string, unknown>): Record<string, unknown> {
  const visual = visualFor({
    name: String(row.name ?? ''),
    slug: String(row.slug ?? ''),
    type: String(row.type ?? ''),
    cuisine: String(row.cuisine ?? ''),
  })
  return {
    id: String(row.id),
    business_id: Number(row.id),
    slug: String(row.slug ?? ''),
    name: String(row.name ?? ''),
    type: String(row.type ?? ''),
    cuisine: String(row.cuisine ?? ''),
    description: String(row.description ?? ''),
    city: String(row.city ?? ''),
    market_slug: String(row.market_slug ?? ''),
    is_partner: Number(row.is_partner ?? 0) ? 1 : 0,
    rating_average: Number(row.rating_average ?? 0),
    rating_count: Number(row.rating_count ?? 0),
    icon: visual.icon,
  }
}

function dishDocFromRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    product_id: Number(row.id),
    business_id: Number(row.business_id),
    category_id: Number(row.category_id ?? 0),
    name: String(row.name ?? ''),
    description: String(row.description ?? ''),
    dietary_tags: String(row.dietary_tags ?? ''),
    business_slug: String(row.business_slug ?? ''),
    business_name: String(row.business_name ?? ''),
    market_slug: String(row.market_slug ?? ''),
    price_cents: Number(row.price_cents ?? 0),
    currency: String(row.currency || 'usd'),
  }
}

async function syncCollectionSynonyms(apiKey: string, collection: string): Promise<number> {
  const part = encodeURIComponent(collection)
  const putRes = await poolRequest(`/synonym_sets/${part}`, {
    method: 'PUT',
    apiKey,
    timeoutMs: SYNC_TIMEOUT_MS,
    body: JSON.stringify({ items: CULINARY_SYNONYMS }),
  })
  if (!putRes.ok) {
    const body = await putRes.text().catch(() => '')
    throw new Error(`SearchHQ synonym set "${collection}" failed (${putRes.status}): ${body}`)
  }

  const descRes = await poolRequest(`/collections/${part}`, {
    method: 'GET',
    apiKey,
    timeoutMs: SYNC_TIMEOUT_MS,
  })
  if (descRes.ok) {
    const described = await descRes.json().catch(() => ({})) as { synonym_sets?: unknown[] }
    const existing = Array.isArray(described.synonym_sets) ? described.synonym_sets.map(String) : []
    if (!existing.includes(collection)) {
      const patchRes = await poolRequest(`/collections/${part}`, {
        method: 'PATCH',
        apiKey,
        timeoutMs: SYNC_TIMEOUT_MS,
        body: JSON.stringify({ synonym_sets: [...existing, collection] }),
      })
      if (!patchRes.ok) {
        const body = await patchRes.text().catch(() => '')
        throw new Error(`SearchHQ attach synonyms "${collection}" failed (${patchRes.status}): ${body}`)
      }
    }
  }
  return CULINARY_SYNONYMS.length
}

export interface SearchHqSyncSummary {
  skipped: boolean
  places: number
  dishes: number
  synonyms: number
}

/**
 * Push all live businesses, active partner dishes, and EN/DE/NL culinary
 * synonyms from Tipami's database into SearchHQ's collections.
 */
export async function syncSearchHqIndexes(): Promise<SearchHqSyncSummary> {
  const { ingestKey } = getSearchHqRuntime()
  if (!isSearchHqWritable())
    return { skipped: true, places: 0, dishes: 0, synonyms: 0 }

  await ensureCollection(ingestKey, PLACES_COLLECTION, {
    id: 'id',
    fields: ['name', 'cuisine', 'description', 'city', 'type'],
    columns: [
      { name: 'business_id', type: 'int' },
      { name: 'market_slug', type: 'keyword' },
      { name: 'is_partner', type: 'int' },
      { name: 'rating_average', type: 'float' },
      { name: 'rating_count', type: 'int' },
    ],
  })

  await ensureCollection(ingestKey, DISHES_COLLECTION, {
    id: 'id',
    fields: ['name', 'description', 'dietary_tags', 'business_name'],
    columns: [
      { name: 'product_id', type: 'int' },
      { name: 'business_id', type: 'int' },
      { name: 'category_id', type: 'int' },
      { name: 'market_slug', type: 'keyword' },
      { name: 'price_cents', type: 'int' },
    ],
  })

  const [placeRows, dishRows] = await Promise.all([
    indexablePlaces(),
    indexableDishes(),
  ])

  const placeDocs = placeRows.map(row => placeDocFromRow(row))

  const dishDocs = dishRows.map(row => dishDocFromRow(row))

  const [places, dishes, placeSynonyms, dishSynonyms] = await Promise.all([
    upsertBatch(ingestKey, PLACES_COLLECTION, placeDocs),
    upsertBatch(ingestKey, DISHES_COLLECTION, dishDocs),
    syncCollectionSynonyms(ingestKey, PLACES_COLLECTION),
    syncCollectionSynonyms(ingestKey, DISHES_COLLECTION),
  ])

  return { skipped: false, places, dishes, synonyms: Math.max(placeSynonyms, dishSynonyms) }
}

/**
 * Incrementally upsert or remove a single dish in SearchHQ right after a
 * merchant creates, updates, toggles availability, or archives it.
 */
export async function syncSearchHqDish(productId: number): Promise<'skipped' | 'upserted' | 'deleted' | 'failed'> {
  const { ingestKey } = getSearchHqRuntime()
  if (!isSearchHqWritable())
    return 'skipped'
  try {
    const rows = await indexableDishById(productId)
    if (rows.length > 0) {
      const body = `${JSON.stringify(dishDocFromRow(rows[0]!))}\n`
      const res = await poolRequest(`/v1/collections/${encodeURIComponent(DISHES_COLLECTION)}/documents`, {
        method: 'POST',
        apiKey: ingestKey,
        timeoutMs: INCREMENTAL_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/x-ndjson' },
        body,
      })
      return res.ok ? 'upserted' : 'failed'
    }
    const delRes = await poolRequest(`/v1/collections/${encodeURIComponent(DISHES_COLLECTION)}/documents/${encodeURIComponent(String(productId))}`, {
      method: 'DELETE',
      apiKey: ingestKey,
      timeoutMs: INCREMENTAL_TIMEOUT_MS,
    })
    return delRes.ok || delRes.status === 404 ? 'deleted' : 'failed'
  }
  catch (error) {
    log.debug(`[searchhq] incremental dish sync failed for product ${productId}`, error)
    return 'failed'
  }
}

/** Incrementally upsert all active dishes for a business after a bulk menu import. */
export async function syncSearchHqBusinessDishes(businessId: number): Promise<number> {
  const { ingestKey } = getSearchHqRuntime()
  if (!isSearchHqWritable())
    return 0
  try {
    const rows = await indexableDishesForBusiness(businessId)
    if (rows.length === 0)
      return 0
    return await upsertBatch(ingestKey, DISHES_COLLECTION, rows.map(row => dishDocFromRow(row)))
  }
  catch (error) {
    log.debug(`[searchhq] incremental business dish sync failed for business ${businessId}`, error)
    return 0
  }
}

/** Incrementally upsert or delete a single business in `tipami_places`. */
export async function syncSearchHqPlace(businessId: number): Promise<'skipped' | 'upserted' | 'deleted' | 'failed'> {
  const { ingestKey } = getSearchHqRuntime()
  if (!isSearchHqWritable())
    return 'skipped'
  try {
    const rows = await indexablePlaceById(businessId)
    if (rows.length > 0) {
      const body = `${JSON.stringify(placeDocFromRow(rows[0]!))}\n`
      const res = await poolRequest(`/v1/collections/${encodeURIComponent(PLACES_COLLECTION)}/documents`, {
        method: 'POST',
        apiKey: ingestKey,
        timeoutMs: INCREMENTAL_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/x-ndjson' },
        body,
      })
      return res.ok ? 'upserted' : 'failed'
    }
    const delRes = await poolRequest(`/v1/collections/${encodeURIComponent(PLACES_COLLECTION)}/documents/${encodeURIComponent(String(businessId))}`, {
      method: 'DELETE',
      apiKey: ingestKey,
      timeoutMs: INCREMENTAL_TIMEOUT_MS,
    })
    return delRes.ok || delRes.status === 404 ? 'deleted' : 'failed'
  }
  catch (error) {
    log.debug(`[searchhq] incremental place sync failed for business ${businessId}`, error)
    return 'failed'
  }
}

/** Fire-and-forget wrapper for business profile / claim updates. */
export function queueSearchHqPlaceSync(businessId: number): void {
  if (!isSearchHqWritable())
    return
  void syncSearchHqPlace(businessId)
}

/** Fire-and-forget wrapper so merchant writes never stall on SearchHQ network latency. */
export function queueSearchHqDishSync(productId: number): void {
  if (!isSearchHqWritable())
    return
  void syncSearchHqDish(productId)
}

/** Fire-and-forget wrapper for bulk menu imports. */
export function queueSearchHqBusinessDishesSync(businessId: number): void {
  if (!isSearchHqWritable())
    return
  void syncSearchHqBusinessDishes(businessId)
}

interface SearchCollectionHit {
  document: Record<string, unknown>
}

async function queryCollection(
  collection: string,
  body: Record<string, unknown>,
): Promise<SearchCollectionHit[] | null> {
  const { readKey, ingestKey } = getSearchHqRuntime()
  const apiKey = readKey || ingestKey
  if (!isSearchHqConfigured() || !apiKey)
    return null
  try {
    const res = await poolRequest(`/v1/collections/${encodeURIComponent(collection)}/search`, {
      method: 'POST',
      apiKey,
      body: JSON.stringify(body),
    })
    if (!res.ok)
      return null
    const json = await res.json().catch(() => null) as { hits?: SearchCollectionHit[] } | null
    return Array.isArray(json?.hits) ? json.hits : []
  }
  catch (error) {
    log.debug(`[searchhq] query "${collection}" fell back to SQL`, error)
    return null
  }
}

export interface SearchHqTypeaheadHits {
  places: Array<{ slug: string, name: string, cuisine: string, city: string, ratingAverage: number, icon: string }>
  dishes: Array<{ id: number, businessId: number, categoryId: number, name: string, businessSlug: string, businessName: string, priceCents: number, currency: string }>
}

/**
 * Typo-tolerant SearchHQ typeahead for places and dishes. Returns `null` when
 * SearchHQ is not configured or unavailable so callers fall back to SQL.
 */
export async function searchTypeaheadViaSearchHq(
  rawQuery: string,
  options: { market?: string, limit?: number } = {},
): Promise<SearchHqTypeaheadHits | null> {
  if (!isSearchHqConfigured())
    return null
  const q = String(rawQuery ?? '').trim()
  if (q.length < 2)
    return null
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 5), 1), 10)
  const dishFetchLimit = Math.min(limit * 3, 25)
  const filter = marketFilter(options.market)

  const [placeHits, dishHits] = await Promise.all([
    queryCollection(PLACES_COLLECTION, { q, limit, typos: 1, ...(filter ? { filter } : {}) }),
    queryCollection(DISHES_COLLECTION, { q, limit: dishFetchLimit, typos: 1, ...(filter ? { filter } : {}) }),
  ])

  if (!placeHits || !dishHits)
    return null
  if (placeHits.length === 0 && dishHits.length === 0)
    return null

  const seenPlaces = new Set<string>()
  const places: SearchHqTypeaheadHits['places'] = []
  for (const { document: doc } of placeHits) {
    const slug = String(doc.slug ?? '')
    const name = String(doc.name ?? '')
    const key = slug.toLowerCase()
    if (!slug || !name || seenPlaces.has(key))
      continue
    seenPlaces.add(key)
    places.push({
      slug,
      name,
      cuisine: String(doc.cuisine ?? ''),
      city: String(doc.city ?? ''),
      ratingAverage: Number(doc.rating_average ?? 0),
      icon: String(doc.icon || 'restaurant-01'),
    })
    if (places.length >= limit)
      break
  }

  const seenDishes = new Set<string>()
  const dishes: SearchHqTypeaheadHits['dishes'] = []
  for (const { document: doc } of dishHits) {
    const businessSlug = String(doc.business_slug ?? '')
    const name = String(doc.name ?? '')
    const dedupKey = `${businessSlug.toLowerCase()}::${name.trim().toLowerCase()}`
    if (!businessSlug || !name || seenDishes.has(dedupKey))
      continue
    seenDishes.add(dedupKey)
    dishes.push({
      id: Number(doc.product_id ?? doc.id ?? 0),
      businessId: Number(doc.business_id ?? 0),
      categoryId: Number(doc.category_id ?? 0),
      name,
      businessSlug,
      businessName: String(doc.business_name ?? ''),
      priceCents: Number(doc.price_cents ?? 0),
      currency: String(doc.currency || 'usd'),
    })
    if (dishes.length >= limit)
      break
  }

  return { places, dishes }
}

/**
 * Typo-tolerant SearchHQ lookup of matching business IDs (direct place matches
 * + businesses with matching menu dishes) for `/discover?q=...`.
 */
export async function searchBusinessIdsViaSearchHq(
  rawQuery: string,
  limit = 80,
): Promise<Set<number> | null> {
  if (!isSearchHqConfigured())
    return null
  const q = String(rawQuery ?? '').trim()
  if (q.length < 2)
    return null

  const [placeHits, dishHits] = await Promise.all([
    queryCollection(PLACES_COLLECTION, { q, limit, typos: 1 }),
    queryCollection(DISHES_COLLECTION, { q, limit, typos: 1 }),
  ])

  if (!placeHits || !dishHits)
    return null

  const ids = new Set<number>()
  for (const { document: doc } of placeHits) {
    const id = Number(doc.business_id ?? doc.id ?? 0)
    if (id > 0)
      ids.add(id)
  }
  for (const { document: doc } of dishHits) {
    const id = Number(doc.business_id ?? 0)
    if (id > 0)
      ids.add(id)
  }
  return ids.size > 0 ? ids : null
}
