import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { gunzipSync } from 'node:zlib'
import { createTiles, parseTileCoords, serveTile, tileHost } from '../../app/Actions/Tiles/serve'
import { requiredMapTiles } from '../../app/Commands/BuildTiles'

test('tiles are wanted for seeded listings beyond the city import bounds', () => {
  const required = requiredMapTiles()
  expect(required.has('12/695/1632')).toBe(true) // Cardoon Farm
  expect(required.has('12/693/1633')).toBe(true) // McGrath Family Farm
})

test('validates zoom/x/y bounds and strips .pbf suffix', () => {
  expect(parseTileCoords('14', '2800', '6543.pbf')).toEqual({ z: 14, x: 2800, y: 6543 })
  expect(parseTileCoords('0', '0', '0.pbf')).toEqual({ z: 0, x: 0, y: 0 })
  expect(parseTileCoords('15', '0', '0.pbf')).toBeNull()
  expect(parseTileCoords('2', '4', '0.pbf')).toBeNull()
  expect(parseTileCoords('-1', '0', '0.pbf')).toBeNull()
  expect(parseTileCoords('13', '../1400', '3271.pbf')).toBeNull()
})

test('reads from MapsHQ with its tile key, and from a host that needs none without', () => {
  const { MAPSHQ_KEY, MAPSHQ_TILES_KEY } = process.env
  try {
    process.env.MAPSHQ_KEY = 'mapshq_sk_search'
    delete process.env.MAPSHQ_TILES_KEY
    expect(tileHost()).toEqual({ upstream: 'https://tiles.openfreemap.org/planet' })
    process.env.MAPSHQ_TILES_KEY = 'mapshq_pk_tiles'
    expect(tileHost().upstreamHeaders).toEqual({ 'X-MapsHQ-Key': 'mapshq_pk_tiles' })
  }
  finally {
    for (const [name, value] of Object.entries({ MAPSHQ_KEY, MAPSHQ_TILES_KEY })) {
      if (value === undefined)
        delete process.env[name]
      else
        process.env[name] = value
    }
  }
  expect(tileHost(' key ')).toEqual({ upstream: 'https://tiles.mapshq.org/tiles.json', upstreamHeaders: { 'X-MapsHQ-Key': 'key' } })
  expect(tileHost('')).toEqual({ upstream: 'https://tiles.openfreemap.org/planet' })
})

describe('the map tile address', () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tipami-tiles-'))
  const keys: Array<string | null> = []
  let host: ReturnType<typeof Bun.serve>
  const tiles = () => createTiles({ upstream: `${host.url.origin}/tiles.json`, upstreamHeaders: { 'X-MapsHQ-Key': 'secret' }, cacheDir, onError: () => {} })

  beforeAll(() => {
    host = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const { origin, pathname } = new URL(request.url)
        keys.push(request.headers.get('X-MapsHQ-Key'))
        return pathname === '/tiles.json'
          ? Response.json({ tiles: [`${origin}/{z}/{x}/{y}.pbf`], maxzoom: 14 })
          : new Response(`tile ${pathname}`)
      },
    })
  })
  afterAll(async () => {
    await host.stop(true)
    rmSync(cacheDir, { recursive: true, force: true })
  })

  test('fetches a tile once with the key, keeps it, and revalidates it', async () => {
    const zipped = new Headers({ 'accept-encoding': 'gzip' })
    const first = await serveTile({ z: 14, x: 8415, y: 5384 }, zipped, tiles())
    expect(first.status).toBe(200)
    expect(new TextDecoder().decode(gunzipSync(await first.arrayBuffer()))).toBe('tile /14/8415/5384.pbf')
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=604800, stale-while-revalidate=2592000')
    expect(keys).toEqual(['secret', 'secret'])

    await host.stop(true)
    const restarted = tiles()
    expect((await serveTile({ z: 14, x: 8415, y: 5384 }, zipped, restarted)).status).toBe(200)
    zipped.set('if-none-match', first.headers.get('ETag')!)
    expect((await serveTile({ z: 14, x: 8415, y: 5384 }, zipped, restarted)).status).toBe(304)
    expect((await serveTile({ z: 14, x: 1, y: 1 }, zipped, restarted)).status).toBe(503)
  })
})
