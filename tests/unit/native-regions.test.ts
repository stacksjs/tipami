import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'
import { route } from '@stacksjs/router'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import { REGIONS } from '../../app/Actions/Business/regions'
import { NATIVE_REGIONS, regionBySlug } from '../../resources/functions/native-api'
import { cachedNativeRegions, readNativeRegions, refreshNativeRegions, REGIONS_SNAPSHOT, watchNativeRegions } from '../../resources/functions/native-regions'
import { refreshDatabase } from '../support/database'
import { loadApiRoutes } from '../support/api-routes'

/**
 * The regions the apps offer come from the server, with the last answer kept
 * for the next launch and for being offline.
 */

refreshDatabase()

beforeAll(async () => {
  await loadApiRoutes()
})

async function regionsAnswer() {
  const response = await route.handleRequest(new Request('http://localhost/regions'))
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() }
}

test('GET /api/regions lists every featured region with what a phone needs', async () => {
  const { status, cache, body } = await regionsAnswer()
  expect(status).toBe(200)
  expect(cache).toContain('public')
  expect(body.data.regions.map((region: { slug: string }) => region.slug)).toEqual(REGIONS.map(region => region.slug))
  expect(body.data.regions[0]).toMatchObject({ slug: 'los-angeles', market: 'los-angeles', currency: 'usd' })
  const regions = readNativeRegions(body)!
  // The first search must cover the same area before and after the server
  // refreshes the snapshot, including the center and radius of each region.
  expect(NATIVE_REGIONS).toEqual(regions)
  expect(regions[0]).toMatchObject({ slug: 'los-angeles', currency: '$' })
  expect(regions.find(region => region.slug === 'wuppertal')?.currency).toBe('€')
})

test('the server list is kept for the next launch, and the compiled list covers a first launch offline', async () => {
  const kept = new Map<string, unknown>()
  const heard: string[][] = []
  const listeners: Array<(name: string) => void> = []
  const storage = {
    get: <T>(name: string) => (kept.get(name) ?? null) as T | null,
    set: async (name: string, value: unknown) => {
      kept.set(name, value)
      for (const listener of listeners) listener(name)
    },
    onChange: (callback: (name: string) => void) => {
      listeners.push(callback)
      return () => {}
    },
  }
  watchNativeRegions({ snapshots: storage }, regions => heard.push(regions.map(region => region.slug)))
  expect(cachedNativeRegions({ snapshots: storage })).toBe(NATIVE_REGIONS)

  const answer = { data: { regions: [{ slug: 'utrecht', name: 'Utrecht', market: 'utrecht', currency: 'eur', latitude: 52.09, longitude: 5.12, radiusMeters: 15_000 }] } }
  const api = { readPublic: async () => ({ ok: true, status: 200, body: answer }) }
  expect((await refreshNativeRegions({ snapshots: storage }, api))?.map(region => region.slug)).toEqual(['utrecht'])
  expect(cachedNativeRegions({ snapshots: storage }).map(region => region.slug)).toEqual(['utrecht'])
  expect(heard).toEqual([['utrecht']])

  // Offline, or an answer that is not a region list, keeps what was known.
  expect(await refreshNativeRegions({ snapshots: storage }, { readPublic: async () => { throw new Error('offline') } })).toBeNull()
  expect(await refreshNativeRegions({ snapshots: storage }, { readPublic: async () => ({ ok: true, status: 200, body: { data: [] } }) })).toBeNull()
  expect(cachedNativeRegions({ snapshots: storage }).map(region => region.slug)).toEqual(['utrecht'])
  expect(regionBySlug('missing', cachedNativeRegions({ snapshots: storage })).slug).toBe('utrecht')
})

test('Home offers the regions the server lists', async () => {
  const { code } = await compileNativeBundle({
    screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
    initialScreen: 'Home',
    root: process.cwd(),
  })
  const screen = mountNativeScreen(code, 'Home', {
    platform: 'ios',
    api: () => ({ data: [] }),
  })
  try {
    await screen.waitFor(() => Boolean(screen.byTestID('native-home-region')), 'region picker is ready')
    screen.press(screen.byTestID('native-home-region')!)
    await screen.waitFor(() => Boolean(screen.byTestID('native-home-region-wuppertal')), 'the compiled regions are offered first')
    expect(screen.byTestID('native-home-region-utrecht')).toBeFalsy()
    // The app learns the server's list at launch; the screen hears it.
    screen.keepSnapshot(REGIONS_SNAPSHOT, { regions: [...NATIVE_REGIONS, { slug: 'utrecht', name: 'Utrecht', market: 'utrecht', currency: 'eur', latitude: 52.09, longitude: 5.12, radiusMeters: 15_000 }] })
    await screen.waitFor(() => Boolean(screen.byTestID('native-home-region-utrecht')), 'a region only the server knows is offered')
    expect(screen.requests.some(request => request.includes('/api/regions'))).toBe(false)
    expect(screen.byTestID('native-home-region-wuppertal')).toBeTruthy()
  }
  finally {
    screen.unmount()
  }
}, 45_000)
