import { join } from 'node:path'
import process from 'node:process'
import type { TileProxy } from 'ts-maps/server'
import { createTileProxy } from 'ts-maps/server'

/** The deepest tiles there are; the map draws closer zooms from these. */
export const TILE_MAX_ZOOM = 14
const TILE_PATH = '/api/tiles'

export interface TileCoords {
  z: number
  x: number
  y: number
}

export function parseTileCoords(zRaw: unknown, xRaw: unknown, yRaw: unknown): TileCoords | null {
  const zStr = String(zRaw ?? '').trim()
  const xStr = String(xRaw ?? '').trim()
  const yStr = String(yRaw ?? '').trim().replace(/\.pbf$/i, '')

  if (!/^\d+$/.test(zStr) || !/^\d+$/.test(xStr) || !/^\d+$/.test(yStr))
    return null

  const z = Number(zStr)
  const x = Number(xStr)
  const y = Number(yStr)
  if (!Number.isInteger(z) || z < 0 || z > TILE_MAX_ZOOM)
    return null

  const limit = 2 ** z
  if (x < 0 || x >= limit || y < 0 || y >= limit)
    return null

  return { z, x, y }
}

/**
 * Where tiles come from: MapsHQ with its key, or OpenFreeMap, which needs
 * none, without. Both are worldwide and use the same layers. MapsHQ loads tiles
 * for publishable keys only and refuses `MAPSHQ_KEY`, which is a secret one.
 */
export function tileHost(key: string | undefined = process.env.MAPSHQ_TILES_KEY): { upstream: string, upstreamHeaders?: Record<string, string> } {
  return key?.trim()
    ? { upstream: 'https://tiles.mapshq.org/tiles.json', upstreamHeaders: { 'X-MapsHQ-Key': key.trim() } }
    : { upstream: 'https://tiles.openfreemap.org/planet' }
}

function tileCacheDir(): string {
  return process.env.TILE_CACHE_ROOT
    || (process.env.STORAGE_ROOT ? join(process.env.STORAGE_ROOT, 'tiles') : join(process.cwd(), 'storage/tiles'))
}

/** Tipami's own tile address in front of a tile host: visitors never see the host or its key. */
export function createTiles(options: Partial<Parameters<typeof createTileProxy>[0]> = {}): TileProxy {
  return createTileProxy({
    ...tileHost(),
    cacheDir: tileCacheDir(),
    basePath: TILE_PATH,
    // The map asks for tiles without a version, so that the first one does not
    // wait for the TileJSON. Streets change slowly: a week is fresh enough.
    unversionedCacheControl: 'public, max-age=604800, stale-while-revalidate=2592000',
    ...options,
  })
}

let tiles: TileProxy | undefined

/** Answer one tile request, from disk or from the host. */
export async function serveTile(
  { z, x, y }: TileCoords,
  headers?: { get?: (name: string) => string | null },
  from: TileProxy = tiles ??= createTiles(),
): Promise<Response> {
  const asked = new Headers()
  for (const name of ['accept-encoding', 'if-none-match']) {
    const value = headers?.get?.(name)
    if (value)
      asked.set(name, value)
  }
  return from.fetch(new Request(`http://localhost${TILE_PATH}/${z}/${x}/${y}.pbf`, { headers: asked }))
}
