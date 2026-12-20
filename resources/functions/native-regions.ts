import type { NativeApi, NativeRegion } from './native-api'
import { NATIVE_REGIONS, nativeCurrencySymbol } from './native-api'

/**
 * The regions the apps offer, from the server.
 *
 * They were compiled into the app, so a new market (or a moved one) needed a
 * release. Now the app asks `GET /api/regions` once a launch
 * (resources/mobile-app.ts) and keeps the answer as a snapshot: every screen
 * reads it on its first frame and hears when it changes, it survives for the
 * next launch and for being offline, and no hidden tab asks the network for
 * it. The compiled list is only what a first launch with no signal starts
 * from.
 */

export const REGIONS_SNAPSHOT = 'tipami-regions'

interface RegionStore {
  get?: <T = unknown>(name: string) => T | null
  set?: (name: string, value: unknown) => unknown
  onChange?: (callback: (name: string) => void) => () => void
}

/** The regions in an answer from `/api/regions`, or null when it is not one. */
export function readNativeRegions(body: unknown): NativeRegion[] | null {
  const list = (body as { data?: { regions?: unknown } } | null)?.data?.regions
  if (!Array.isArray(list))
    return null
  const regions = list.flatMap((entry): NativeRegion[] => {
    const region = entry as Record<string, unknown>
    const { slug, name, market, currency, latitude, longitude, radiusMeters } = region
    if (typeof slug !== 'string' || !/^[a-z0-9-]{1,64}$/.test(slug) || typeof name !== 'string' || !name
      || typeof market !== 'string' || typeof currency !== 'string'
      || !Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(radiusMeters) || Number(radiusMeters) <= 0)
      return []
    return [{
      slug,
      name,
      market,
      currency: nativeCurrencySymbol(currency),
      latitude: Number(latitude),
      longitude: Number(longitude),
      radiusMeters: Number(radiusMeters),
    }]
  })
  return regions.length ? regions : null
}

/** What the last launch learned, or the compiled list. Synchronous, for a screen's first frame. */
export function cachedNativeRegions(host: { snapshots?: RegionStore }): NativeRegion[] {
  try {
    const saved = host.snapshots?.get?.<unknown>(REGIONS_SNAPSHOT)
    return readNativeRegions({ data: { regions: (saved as { regions?: unknown } | null)?.regions } }) ?? NATIVE_REGIONS
  }
  catch {
    return NATIVE_REGIONS
  }
}

/** Ask the server, keep what it says, and answer it; null when it could not be asked. */
export async function refreshNativeRegions(host: { snapshots?: RegionStore }, api: Pick<NativeApi, 'readPublic'>): Promise<NativeRegion[] | null> {
  const response = await api.readPublic('/api/regions').catch(() => null)
  const regions = response?.ok ? readNativeRegions(response.body) : null
  if (!regions)
    return null
  try {
    // Kept as the server sent it, so the next launch reads it the same way.
    await host.snapshots?.set?.(REGIONS_SNAPSHOT, { at: Date.now(), regions: (response!.body as { data: { regions: unknown } }).data.regions })
  }
  catch {
    // Used now, and asked again next time.
  }
  return regions
}

/** Call back with the regions whenever the app learns a new list. */
export function watchNativeRegions(host: { snapshots?: RegionStore }, callback: (regions: NativeRegion[]) => void): () => void {
  return host.snapshots?.onChange?.((name) => {
    if (name === REGIONS_SNAPSHOT)
      callback(cachedNativeRegions(host))
  }) ?? (() => {})
}
