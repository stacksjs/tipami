import type { RegionBox } from '../Actions/Business/regions'
import { defineCommand, log } from '@stacksjs/cli'
import { ALL_BUSINESSES } from '../../database/data/businesses'
import { REGIONS } from '../Actions/Business/regions'
import { createTiles, TILE_MAX_ZOOM } from '../Actions/Tiles/serve'

/** Overview to street level. Buildings and house numbers (z14) are fetched as people look at them. */
const MAX_ZOOM = 13
const REGION_PADDING = 0.08
/** Keep the viewport around listings that sit outside the regional import bounds. */
const LISTING_PADDING = 0.04

function tileX(longitude: number, zoom: number): number {
  return Math.floor(((longitude + 180) / 360) * 2 ** zoom)
}

function tileY(latitude: number, zoom: number): number {
  const radians = latitude * Math.PI / 180
  return Math.floor((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * 2 ** zoom)
}

export function requiredMapTiles(maxZoom: number = MAX_ZOOM): Set<string> {
  const wanted = new Set<string>()

  function include(box: RegionBox, padding: number): void {
    for (let zoom = 0; zoom <= maxZoom; zoom++) {
      const west = tileX(box.west - padding, zoom)
      const east = tileX(box.east + padding, zoom)
      const north = tileY(box.north + padding, zoom)
      const south = tileY(box.south - padding, zoom)
      for (let x = west; x <= east; x++) {
        for (let y = north; y <= south; y++)
          wanted.add(`${zoom}/${x}/${y}`)
      }
    }
  }

  for (const { box } of REGIONS)
    include(box, REGION_PADDING)

  for (const { latitude, longitude } of ALL_BUSINESSES)
    include({ south: latitude, north: latitude, west: longitude, east: longitude }, LISTING_PADDING)

  return wanted
}

/** Requests to the tile host at a time. */
const WORKERS = 4

export default defineCommand({
  name: 'build:tiles',
  description: 'Fetch the map tiles of every region and listing into the tile cache, ahead of the first visitor',
  options: {
    '--max-zoom': 'Highest zoom level to fetch, up to 14 (default 13)',
  },
  async handle({ maxZoom }) {
    const targetZoom = maxZoom ? Math.min(TILE_MAX_ZOOM, Math.max(0, Number(maxZoom) || MAX_ZOOM)) : MAX_ZOOM
    const wanted = [...requiredMapTiles(targetZoom)]
    const tiles = createTiles({ maxTiles: Math.max(10_000, wanted.length * 2) })
    const failed: string[] = []
    let fetched = 0

    const queue = wanted.values()
    await Promise.all(Array.from({ length: WORKERS }, async () => {
      for (const key of queue) {
        const [z, x, y] = key.split('/').map(Number) as [number, number, number]
        const tile = await tiles.tile(z, x, y).catch(() => undefined)
        if (tile === undefined || tile?.from === 'stale')
          failed.push(key)
        else if (tile?.from === 'host' && ++fetched % 50 === 0)
          log.info(`Fetched ${fetched} tiles`)
      }
    }))

    if (failed.length)
      throw new Error(`${failed.length} of ${wanted.length} map tiles could not be fetched; run it again to fetch the rest`)
    log.success(`${wanted.length} map tiles ready through z${targetZoom} (${fetched} fetched)`)
  },
})
