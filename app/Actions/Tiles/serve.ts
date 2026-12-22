import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'

const ARCHIVE_BUCKET = 'https://btrfs.openfreemap.com'
const TILE_MAX_ZOOM = 14
const UPSTREAM_COOLDOWN_MS = 60_000
const UPSTREAM_FAIL_LIMIT = 3
/** Tiles kept on disk, around 500 MB. Over it, the oldest tenth goes. */
const MAX_CACHED_TILES = 10_000

let upstreamFailures = 0
let upstreamOpenUntil = 0
/** How many tiles each cache folder holds, counted once and then kept up to date. */
const cachedTiles = new Map<string, Promise<number>>()

export interface TileCoords {
  z: number
  x: number
  y: number
}

export interface TileResponseData {
  bytes: Uint8Array
  gzipped: boolean
  source: 'static' | 'cache' | 'archive'
}

interface TileArchive {
  getZxy: (z: number, x: number, y: number, signal?: AbortSignal) => Promise<{ data: ArrayBuffer } | undefined>
}

let archivePromise: Promise<TileArchive | null> | null = null
const inflight = new Map<string, Promise<TileResponseData | null>>()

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

export function isGzipped(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1F && bytes[1] === 0x8B
}

function writeAtomically(file: string, contents: Uint8Array): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  mkdirSync(dirname(file), { recursive: true })
  try {
    writeFileSync(temporary, contents)
    renameSync(temporary, file)
  }
  finally {
    rmSync(temporary, { force: true })
  }
}

async function tilesIn(root: string): Promise<string[]> {
  return await Array.fromAsync(new Bun.Glob('**/*.pbf').scan({ cwd: root, absolute: true })).catch(() => [])
}

/** Delete the oldest tiles until nine tenths of `max` are left. How many remain. */
export async function trimTileCache(root: string, max = MAX_CACHED_TILES): Promise<number> {
  const files = await tilesIn(root)
  if (files.length <= max)
    return files.length
  const aged = (await Promise.all(files.map(async path => ({ path, at: (await stat(path).catch(() => null))?.mtimeMs ?? 0 }))))
    .sort((one, other) => one.at - other.at)
  const stale = aged.slice(0, files.length - Math.floor(max * 0.9))
  for (const { path } of stale)
    rmSync(path, { force: true })
  return files.length - stale.length
}

/** One tile was written; keep the folder within its size, across restarts. */
function tileCached(root: string, max = MAX_CACHED_TILES): void {
  const known = cachedTiles.get(root)
  cachedTiles.set(root, (known ? known.then(count => count + 1) : tilesIn(root).then(files => files.length))
    .then(count => count > max ? trimTileCache(root, max) : count)
    .catch(() => 0))
}

export async function latestPlanetArchiveUrl(): Promise<string> {
  const index = await fetch(`${ARCHIVE_BUCKET}/files.txt`, { signal: AbortSignal.timeout(15_000) })
  if (!index.ok)
    throw new Error(`OpenFreeMap archive index returned HTTP ${index.status}`)

  const entries = new Set((await index.text()).split(/\s+/))
  const archive = [...entries]
    .filter(path => /^areas\/planet\/\d{8}_\d{6}_pt\/tiles\.pmtiles$/.test(path))
    .filter(path => entries.has(`${dirname(path)}/done`))
    .sort()
    .at(-1)
  if (!archive)
    throw new Error('OpenFreeMap has no completed planet archive in its index')

  return `${ARCHIVE_BUCKET}/${archive}`
}

async function openArchive(): Promise<TileArchive | null> {
  if (!archivePromise) {
    archivePromise = (async () => {
      try {
        const { FetchSource, PMTiles, TileType } = await import('pmtiles')
        const url = await latestPlanetArchiveUrl()
        const source = new FetchSource(url, new Headers({ 'User-Agent': 'Tipami map server (https://tipami.org)' }))
        const archive = new PMTiles(source)
        const header = await archive.getHeader()
        if (header.tileType !== TileType.Mvt || header.maxZoom < TILE_MAX_ZOOM)
          return null
        return archive
      }
      catch {
        archivePromise = null
        return null
      }
    })()
  }
  return archivePromise
}

/**
 * Serve a self-hosted vector tile (`0..14`).
 *
 * Checks bundled `public/tiles/` first (z0-z13), then the machine-local
 * `storage/tiles/` disk cache (z14 detail tiles with full building footprints,
 * residential street names, and neighborhood POIs). On a cache miss, reads the
 * exact byte range from OpenFreeMap's public PMTiles archive and persists it
 * atomically into `storage/tiles/` so subsequent loads never leave disk.
 */
export async function readVectorTile(
  coords: TileCoords,
  options?: {
    staticRoot?: string
    cacheRoot?: string
    allowUpstream?: boolean
    archive?: TileArchive | null
  },
): Promise<TileResponseData | null> {
  const staticRoot = options?.staticRoot ?? join(process.cwd(), 'public/tiles')
  const cacheRoot = options?.cacheRoot
    ?? process.env.TILE_CACHE_ROOT
    ?? (process.env.STORAGE_ROOT ? join(process.env.STORAGE_ROOT, 'tiles') : join(process.cwd(), 'storage/tiles'))
  const rel = `${coords.z}/${coords.x}/${coords.y}.pbf`

  const staticPath = join(staticRoot, rel)
  if (existsSync(staticPath)) {
    const bytes = new Uint8Array(await Bun.file(staticPath).arrayBuffer())
    return { bytes, gzipped: isGzipped(bytes), source: 'static' }
  }

  const cachePath = join(cacheRoot, rel)
  if (existsSync(cachePath)) {
    const bytes = new Uint8Array(await Bun.file(cachePath).arrayBuffer())
    return { bytes, gzipped: isGzipped(bytes), source: 'cache' }
  }

  if (options?.allowUpstream === false)
    return null

  // Per-upstream circuit breaker: avoid stalling requests for 15-30s when OpenFreeMap is unreachable.
  if (options?.archive === undefined && upstreamOpenUntil > Date.now())
    return null

  const dedupeKey = `${cacheRoot}:${rel}`
  const existing = inflight.get(dedupeKey)
  if (existing)
    return existing

  const task = (async (): Promise<TileResponseData | null> => {
    try {
      const archive = options?.archive !== undefined ? options.archive : await openArchive()
      if (!archive) {
        if (options?.archive === undefined && ++upstreamFailures >= UPSTREAM_FAIL_LIMIT)
          upstreamOpenUntil = Date.now() + UPSTREAM_COOLDOWN_MS
        return null
      }
      const tile = await archive.getZxy(coords.z, coords.x, coords.y, AbortSignal.timeout(15_000))
      upstreamFailures = 0
      if (!tile?.data)
        return null
      const bytes = new Uint8Array(tile.data)
      if (bytes.byteLength === 0)
        return null
      try {
        writeAtomically(cachePath, bytes)
        tileCached(cacheRoot)
      }
      catch {
        // Non-fatal: still serve the fetched tile bytes even on a read-only disk.
      }
      return { bytes, gzipped: isGzipped(bytes), source: 'archive' }
    }
    catch {
      if (options?.archive === undefined && ++upstreamFailures >= UPSTREAM_FAIL_LIMIT)
        upstreamOpenUntil = Date.now() + UPSTREAM_COOLDOWN_MS
      return null
    }
    finally {
      inflight.delete(dedupeKey)
    }
  })()

  inflight.set(dedupeKey, task)
  return task
}

export function tileResponse(tile: TileResponseData | null, requestHeaders?: { get?: (name: string) => string | null }): Response {
  if (!tile)
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=60' } })

  const etag = `"${createHash('sha1').update(tile.bytes).digest('hex').slice(0, 16)}"`
  const ifNoneMatch = requestHeaders?.get?.('if-none-match')
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-protobuf',
    'Cache-Control': 'public, max-age=604800, immutable',
    'ETag': etag,
    'Vary': 'Accept-Encoding',
    'X-Tipami-Tile-Source': tile.source,
  }
  if (tile.gzipped)
    headers['Content-Encoding'] = 'gzip'

  const etagMatches = Boolean(
    ifNoneMatch && ifNoneMatch.split(',').some((candidate) => {
      const cleaned = candidate.trim().replace(/^W\//i, '')
      return cleaned === '*' || cleaned === etag
    }),
  )
  if (etagMatches)
    return new Response(null, { status: 304, headers })

  headers['Content-Length'] = String(tile.bytes.byteLength)
  return new Response(tile.bytes as BodyInit, { status: 200, headers })
}
