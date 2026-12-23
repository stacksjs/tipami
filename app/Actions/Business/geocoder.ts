import { log } from '@stacksjs/logging'
import { GeocoderChain, MapsHQGeocoder, NominatimGeocoder, PhotonGeocoder } from 'ts-maps/services'
import type { GeocoderOptions, GeocoderProvider, GeocodingResult, LatLngLike } from 'ts-maps/services'

export type GeocoderSource = 'mapshq' | 'photon' | 'nominatim'
export type GeocoderCaller = 'address_registry' | 'location_search' | 'location_reverse'

export interface GeocodedOutcome {
  results: GeocodingResult[]
  source: GeocoderSource | 'none'
  fallback: boolean
}

const DEFAULT_PHOTON_URL = 'https://photon.komoot.io'
const DEFAULT_NOMINATIM_URL = 'https://nominatim.openstreetmap.org'
const USER_AGENT = 'Tipami/1.0 (https://tipami.org)'
const DEFAULT_TIMEOUT_MS = 2500

const RESULT_SOURCE = new WeakMap<GeocodingResult[], GeocoderSource>()

interface CachedChain {
  key: string
  hasMapsHq: boolean
  chain: GeocoderChain
}

let cached: CachedChain | undefined

function configuredMapsHqKey(): string {
  return (process.env.MAPSHQ_KEY || process.env.MAPSHQ_API_KEY || '').trim()
}

function configuredMapsHqUrl(): string | undefined {
  const raw = (process.env.MAPSHQ_API_URL || process.env.MAPSHQ_URL || '').trim()
  return raw || undefined
}

function configuredTimeoutMs(): number {
  const raw = Number(process.env.TIPAMI_GEOCODER_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : DEFAULT_TIMEOUT_MS
}

/**
 * Per-provider fetch timeout that converts a provider-local timeout into a
 * regular Error (not AbortError/TimeoutError) so GeocoderChain falls through
 * to the next provider while still honoring caller-initiated aborts.
 */
function providerFetch(source: GeocoderSource, timeoutMs: number): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const callerSignal = init?.signal
    if (callerSignal?.aborted)
      throw callerSignal.reason instanceof Error ? callerSignal.reason : new DOMException('The operation was aborted.', 'AbortError')

    const controller = new AbortController()
    let timedOut = false
    const onAbort = () => controller.abort(callerSignal?.reason)
    callerSignal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    try {
      return await fetch(input, { ...init, signal: controller.signal })
    }
    catch (err) {
      if (timedOut && !callerSignal?.aborted)
        throw new Error(`${source} geocoder timed out after ${timeoutMs} ms`)
      throw err
    }
    finally {
      clearTimeout(timer)
      callerSignal?.removeEventListener('abort', onAbort)
    }
  }) as typeof fetch
}

function trackProvider(provider: GeocoderProvider, source: GeocoderSource): GeocoderProvider {
  return {
    name: provider.name,
    autocomplete: provider.autocomplete,
    get attribution() {
      return provider.attribution
    },
    async search(query: string, opts?: GeocoderOptions): Promise<GeocodingResult[]> {
      const results = (await provider.search(query, opts)).slice()
      RESULT_SOURCE.set(results, source)
      return results
    },
    async reverse(center: LatLngLike, opts?: GeocoderOptions): Promise<GeocodingResult[]> {
      const results = (await provider.reverse(center, opts)).slice()
      RESULT_SOURCE.set(results, source)
      return results
    },
  }
}

function resolveChain(): CachedChain {
  const apiKey = configuredMapsHqKey()
  const mapsHqBaseUrl = configuredMapsHqUrl()
  const photonBaseUrl = (process.env.TIPAMI_PHOTON_URL || DEFAULT_PHOTON_URL).trim()
  const nominatimBaseUrl = (process.env.TIPAMI_NOMINATIM_URL || DEFAULT_NOMINATIM_URL).trim()
  const timeoutMs = configuredTimeoutMs()
  const key = JSON.stringify([apiKey, mapsHqBaseUrl ?? '', photonBaseUrl, nominatimBaseUrl, timeoutMs])

  if (cached && cached.key === key)
    return cached

  const providers: GeocoderProvider[] = []
  const hasMapsHq = apiKey.length > 0
  if (hasMapsHq) {
    providers.push(trackProvider(new MapsHQGeocoder({
      apiKey,
      ...(mapsHqBaseUrl ? { baseUrl: mapsHqBaseUrl } : {}),
      timeoutMs,
    }), 'mapshq'))
  }

  providers.push(
    trackProvider(new PhotonGeocoder({
      baseUrl: photonBaseUrl,
      userAgent: USER_AGENT,
      fetch: providerFetch('photon', timeoutMs),
    }), 'photon'),
    trackProvider(new NominatimGeocoder({
      baseUrl: nominatimBaseUrl,
      userAgent: USER_AGENT,
      fetch: providerFetch('nominatim', timeoutMs),
    }), 'nominatim'),
  )

  cached = {
    key,
    hasMapsHq,
    chain: new GeocoderChain(providers, { fallThroughOnEmpty: true }),
  }
  return cached
}

/** Reset the cached geocoder chain and its rate-limit windows (used in tests). */
export function resetOpenGeocoder(): void {
  cached = undefined
}

/**
 * Forward geocode using MapsHQ when configured, falling back to Photon and
 * Nominatim. Logs only which source answered, never the typed query or address.
 */
export async function geocodeSearch(
  query: string,
  opts: GeocoderOptions = {},
  caller: GeocoderCaller = 'address_registry',
): Promise<GeocodedOutcome> {
  const trimmed = query.trim()
  if (!trimmed)
    return { results: [], source: 'none', fallback: false }

  const { chain, hasMapsHq } = resolveChain()
  try {
    const results = await chain.search(trimmed, opts)
    const source: GeocoderSource | 'none' = results.length > 0 ? (RESULT_SOURCE.get(results) ?? 'none') : 'none'
    const fallback = hasMapsHq && source !== 'mapshq' && source !== 'none'
    log.info('[tipami:geocoder] resolved', {
      operation: 'search',
      caller,
      source,
      fallback,
      configuredMapsHq: hasMapsHq,
      resultCount: results.length,
    })
    return { results, source, fallback }
  }
  catch {
    log.warn('[tipami:geocoder] failed', {
      operation: 'search',
      caller,
      configuredMapsHq: hasMapsHq,
    })
    return { results: [], source: 'none', fallback: false }
  }
}

/**
 * Reverse geocode coordinates using MapsHQ when configured, falling back to
 * Photon and Nominatim. Logs only which source answered, never coordinates.
 */
export async function geocodeReverse(
  center: LatLngLike,
  opts: GeocoderOptions = {},
  caller: GeocoderCaller = 'location_reverse',
): Promise<GeocodedOutcome> {
  const { chain, hasMapsHq } = resolveChain()
  try {
    const results = await chain.reverse(center, opts)
    const source: GeocoderSource | 'none' = results.length > 0 ? (RESULT_SOURCE.get(results) ?? 'none') : 'none'
    const fallback = hasMapsHq && source !== 'mapshq' && source !== 'none'
    log.info('[tipami:geocoder] resolved', {
      operation: 'reverse',
      caller,
      source,
      fallback,
      configuredMapsHq: hasMapsHq,
      resultCount: results.length,
    })
    return { results, source, fallback }
  }
  catch {
    log.warn('[tipami:geocoder] failed', {
      operation: 'reverse',
      caller,
      configuredMapsHq: hasMapsHq,
    })
    return { results: [], source: 'none', fallback: false }
  }
}
