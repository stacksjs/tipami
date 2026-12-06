import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineCommand, log } from '@stacksjs/cli'
import { isRetiredOsmListing } from '../../database/data/retired-osm-listings'
import type { Region } from '../Actions/Business/regions'
import { buildCustomRegion, REGIONS, regionBySlug } from '../Actions/Business/regions'

/**
 * Import real businesses from OpenStreetMap for any featured region OR any
 * arbitrary city/country worldwide (`--city`, `--lat`, `--lng`, `--country`).
 *
 * Queries both `node` and `way` (`out center`) so building-mapped restaurants,
 * cafes, bakeries, bars, and farm shops are captured alongside point nodes.
 */

interface OsmElement {
  id: number
  type: 'node' | 'way'
  lat?: number
  lon?: number
  center?: { lat: number, lon: number }
  tags?: Record<string, string>
}

const amenities = new Map([
  ['restaurant', 'restaurant'],
  ['cafe', 'cafe'],
  ['fast_food', 'restaurant'],
  ['biergarten', 'restaurant'],
  ['bar', 'bar'],
  ['pub', 'bar'],
  ['ice_cream', 'cafe'],
])
const shops = new Map([
  ['bakery', 'bakery'],
  ['pastry', 'bakery'],
  ['greengrocer', 'grocery'],
  ['deli', 'grocery'],
  ['organic', 'grocery'],
  ['farm', 'farm'],
])
const weekdays = new Map(['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'].map((day, i) => [day, i]))

/** The export name and file each region's listings are written to. */
function fileFor(region: Region): { path: string, constant: string } {
  const suffix = region.slug === 'los-angeles' ? '' : `-${region.slug}`
  const constant = region.slug === 'los-angeles'
    ? 'OSM_LISTINGS'
    : `OSM_LISTINGS_${region.slug.toUpperCase().replace(/-/g, '_')}`

  return { path: `osm-listings${suffix}.ts`, constant }
}

function queryFor(boxCoords: { south: number, west: number, north: number, east: number }, maxElements = 500): string {
  const box = `${boxCoords.south},${boxCoords.west},${boxCoords.north},${boxCoords.east}`

  return `[out:json][timeout:90];
(
  node["amenity"~"^(restaurant|cafe|fast_food|biergarten|bar|pub|ice_cream)$"]["name"](${box});
  way["amenity"~"^(restaurant|cafe|fast_food|biergarten|bar|pub|ice_cream)$"]["name"](${box});
  node["shop"~"^(bakery|pastry|greengrocer|deli|organic|farm)$"]["name"](${box});
  way["shop"~"^(bakery|pastry|greengrocer|deli|organic|farm)$"]["name"](${box});
);
out center ${maxElements};`
}

export default defineCommand((cli) => {
  cli
    .command('import:places', 'Fetch real listings for any region or city from OpenStreetMap')
    .option('--region <slug>', `Featured region: ${REGIONS.map(region => region.slug).join(', ')}`, { default: 'los-angeles' })
    .option('--city <name>', 'Import any arbitrary city worldwide (pair with --lat and --lng)')
    .option('--country <code>', 'ISO-3166-1 alpha-2 country code for --city (e.g. DE, US, NL, GB)')
    .option('--lat <number>', 'Centre latitude for custom city import')
    .option('--lng <number>', 'Centre longitude for custom city import')
    .option('--radius <meters>', 'Search radius in metres for custom city import', { default: 12000 })
    .option('--box <coords>', 'Override bounding box as south,west,north,east')
    .option('--limit <count>', 'How many to keep', { default: 250 })
    .option('--merge', 'Preserve existing entries in the target seed file and append new ones', { default: false })
    .option('--output <file>', 'Write a reviewable JSON snapshot instead of the seed file')
    .action(async (options: {
      region?: string
      city?: string
      country?: string
      lat?: number | string
      lng?: number | string
      radius?: number | string
      box?: string
      limit?: number
      merge?: boolean
      output?: string
    }) => {
      let region: Region | undefined
      if (options.city && options.lat !== undefined && options.lng !== undefined) {
        const lat = Number(options.lat)
        const lng = Number(options.lng)
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180)
          throw new Error('Pass valid coordinates: --lat between -90 and 90, --lng between -180 and 180.')
        region = buildCustomRegion({
          name: options.city,
          countryCode: options.country,
          latitude: lat,
          longitude: lng,
          radiusMeters: Number(options.radius ?? 12000),
        })
      }
      else {
        region = regionBySlug(options.region)
      }

      if (!region)
        throw new Error(`Unknown region "${options.region}". Pass --region <slug> or --city <name> --lat <lat> --lng <lng>.`)

      let queryBox = region.box
      if (options.box) {
        const parts = String(options.box).split(',').map(Number)
        if (parts.length !== 4 || parts.some(n => !Number.isFinite(n)))
          throw new Error('Pass --box as south,west,north,east.')
        queryBox = { south: parts[0]!, west: parts[1]!, north: parts[2]!, east: parts[3]! }
      }

      const limit = Number(options.limit ?? 250)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 600)
        throw new Error('Choose an import limit between 1 and 600.')

      log.info(`Asking Overpass for restaurants, cafes, bakeries and food shops around ${region.name}...`)

      const endpoints = [
        'https://overpass-api.de/api/interpreter',
        'https://overpass.kumi.systems/api/interpreter',
        'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
      ]
      let payload: { elements?: OsmElement[], remark?: string } | null = null
      let lastError = 'Overpass request failed.'
      for (const endpoint of endpoints) {
        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            signal: AbortSignal.timeout(95_000),
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': 'Tipami/1.0 (https://tipami.org)',
            },
            body: `data=${encodeURIComponent(queryFor(queryBox, Math.min(800, limit * 2)))}`,
          })
          if (!response.ok) {
            lastError = `${endpoint} answered ${response.status}.`
            continue
          }
          const body = await response.json() as { elements?: OsmElement[], remark?: string }
          if (body.remark || !Array.isArray(body.elements)) {
            lastError = `${endpoint} returned an incomplete snapshot.`
            continue
          }
          payload = body
          break
        }
        catch (err) {
          lastError = String(err)
        }
      }

      if (!payload?.elements)
        throw new Error(lastError)

      const elements = payload.elements
      log.info(`Overpass returned ${elements.length} places`)

      const file = fileFor(region)
      const target = join(process.cwd(), 'database', 'data', file.path)
      const listings: Array<ReturnType<typeof shape> & object> = []
      const seen = new Set<string>()
      const seenSourceIds = new Set<string>()

      if (options.merge && existsSync(target)) {
        const existingText = readFileSync(target, 'utf8')
        const marker = existingText.indexOf(' = [')
        const arrayStart = marker !== -1 ? marker + 3 : existingText.indexOf('[')
        const arrayEnd = existingText.lastIndexOf(']')
        if (arrayStart !== -1 && arrayEnd > arrayStart) {
          try {
            const existing = JSON.parse(existingText.slice(arrayStart, arrayEnd + 1)) as Array<any>
            for (const item of existing) {
              if (!item?.slug || isRetiredOsmListing(region.slug, item))
                continue
              seen.add(item.slug)
              if (item.sourceId)
                seenSourceIds.add(item.sourceId)
              listings.push(item)
            }
          }
          catch {}
        }
      }

      for (const element of elements) {
        if (listings.length >= limit)
          break

        const listing = shape(element, region)

        if (!listing || isRetiredOsmListing(region.slug, listing))
          continue

        if (seen.has(listing.slug) || seenSourceIds.has(listing.sourceId))
          continue

        seen.add(listing.slug)
        seenSourceIds.add(listing.sourceId)
        listings.push(listing)
      }

      if (!listings.length)
        throw new Error('The snapshot contains no usable listings.')

      if (options.output) {
        writeFileSync(options.output, `${JSON.stringify({ region: region.slug, listings }, null, 2)}\n`, { flag: 'wx' })
        log.success(`Saved ${listings.length} listings to ${options.output}`)
        return
      }

      writeFileSync(target, render(listings, region, file.constant))

      const withHours = listings.filter(listing => listing.hours.length > 0).length
      log.success(`Wrote ${listings.length} ${region.name} listings (${withHours} with hours) to database/data/${file.path}`)
    })
})

function shape(element: OsmElement, region: Region) {
  const tags = element.tags ?? {}
  const name = clean(tags.name ?? '', 60)
  const lat = element.type === 'node' ? element.lat : element.center?.lat
  const lon = element.type === 'node' ? element.lon : element.center?.lon

  if ((element.type !== 'node' && element.type !== 'way') || !Number.isSafeInteger(element.id) || element.id < 1
    || !name || !slugify(name) || typeof lat !== 'number' || typeof lon !== 'number'
    || !Number.isFinite(lat) || !Number.isFinite(lon))
    return null

  const type = amenities.get(tags.amenity ?? '') ?? shops.get(tags.shop ?? '')
  if (!type)
    return null

  const parts = [tags['addr:housenumber'], tags['addr:street']]
  const street = (region.addressStyle === 'street-first' ? parts.reverse() : parts)
    .filter(Boolean)
    .join(' ')

  const phone = clean(tags.phone ?? tags['contact:phone'] ?? '', 40)
  const website = clean(tags.website ?? tags['contact:website'] ?? '', 200)

  return {
    name,
    source: 'osm' as const,
    sourceId: `${element.type}/${element.id}`,
    slug: region.slug === 'los-angeles' ? slugify(name) : `${region.slug}-${slugify(name)}`,
    type,
    cuisine: clean(cuisine(tags), 200),
    description: '',
    address: clean(street, 500),
    city: clean(tags['addr:city'] ?? '', 120) || region.cityFallback,
    postalCode: clean(tags['addr:postcode'] ?? '', 30),
    ...(phone ? { phone } : {}),
    ...(website ? { website } : {}),
    latitude: Number(lat.toFixed(6)),
    longitude: Number(lon.toFixed(6)),
    priceTier: 2,
    region: region.slug,
    hours: parseHours(String(tags.opening_hours ?? '')),
  }
}

function clean(value: string, max: number): string {
  return value.replace(/[—–]/g, '-').replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

/** OSM's `cuisine` tag is semicolon-separated and lowercase with underscores. */
function cuisine(tags: Record<string, string>): string {
  const raw = String(tags.cuisine ?? '').split(';').filter(Boolean).slice(0, 2)

  if (raw.length === 0) {
    if (tags.amenity === 'cafe' || tags.amenity === 'ice_cream')
      return tags.amenity === 'ice_cream' ? 'Ice Cream' : 'Coffee'
    if (tags.amenity === 'biergarten')
      return 'German'
    if (tags.shop === 'bakery' || tags.shop === 'pastry')
      return 'Bakery'
    return ''
  }

  return raw
    .map(word => word.replace(/_/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase()))
    .join(', ')
}

function parseHours(value: string): Array<{ day: number, open: number, close: number }> {
  if (!value)
    return []

  if (value.trim() === '24/7')
    return [0, 1, 2, 3, 4, 5, 6].map(day => ({ day, open: 0, close: 1440 }))

  const out: Array<{ day: number, open: number, close: number }> = []

  for (const rule of value.split(';').map(r => r.trim()).filter(Boolean)) {
    const match = rule.match(/^([A-Za-z,\-]+)\s+(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/)

    if (!match)
      return []

    const [, dayPart, openHour, openMinute, closeHour, closeMinute] = match
    const open = Number(openHour) * 60 + Number(openMinute)
    const close = Number(closeHour) * 60 + Number(closeMinute)
    if (Number(openMinute) > 59 || Number(closeMinute) > 59 || open >= 1440 || close >= 2880 || close === open || close > open + 1440)
      return []
    const endsAt = close < open ? close + 1440 : close

    for (const token of String(dayPart).split(',')) {
      const range = token.trim().toLowerCase().split('-')
      const from = weekdays.get(range[0] ?? '')
      const to = range.length > 1 ? weekdays.get(range[1] ?? '') : from

      if (from === undefined || to === undefined)
        return []

      for (let day = from; ; day = (day + 1) % 7) {
        out.push({ day, open, close: endsAt })

        if (day === to)
          break
      }
    }
  }

  return out
}

function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

function render(listings: unknown[], region: Region, constant: string): string {
  const header = `/**
 * Real places around ${region.name}, imported from OpenStreetMap.
 *
 * Generated by \`buddy import:places --region ${region.slug}\`. Do not edit by
 * hand: the curated listings live in \`businesses.ts\`, which is where a
 * correction belongs.
 *
 * Data from OpenStreetMap contributors, ODbL.
 */

import type { SeedBusiness } from './businesses'

export const ${constant}: SeedBusiness[] = `

  return `${header + JSON.stringify(listings, null, 2)}\n`
}
