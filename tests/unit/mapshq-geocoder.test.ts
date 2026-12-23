import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { log } from '@stacksjs/logging'
import { clearLocationGeocodeCache, detectVisitorLocation, searchLocations } from '../../app/Actions/Business/locations'
import { resetOpenGeocoder } from '../../app/Actions/Business/geocoder'
import { addressFromRegistry } from '../../app/Actions/Customer/address-registry'

type Mode = 'ok' | 'timeout' | 'rate_limit' | 'error' | 'empty'

interface ServerState {
  mapsHqMode: Mode
  photonMode: Mode
  nominatimMode: Mode
  hits: { mapshq: number, photon: number, nominatim: number }
  lastMapsHqKey: string | null
  timers: Set<ReturnType<typeof setTimeout>>
}

const state: ServerState = {
  mapsHqMode: 'ok',
  photonMode: 'ok',
  nominatimMode: 'ok',
  hits: { mapshq: 0, photon: 0, nominatim: 0 },
  lastMapsHqKey: null,
  timers: new Set(),
}

function stall(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      state.timers.delete(t)
      resolve()
    }, ms)
    state.timers.add(t)
  })
}

const mapsHqServer = Bun.serve({
  port: 0,
  async fetch(req) {
    state.hits.mapshq += 1
    state.lastMapsHqKey = req.headers.get('x-mapshq-key')
    const url = new URL(req.url)

    if (state.mapsHqMode === 'timeout') {
      await stall(400)
      return Response.json({ results: [] })
    }
    if (state.mapsHqMode === 'rate_limit') {
      return new Response(JSON.stringify({
        error: { code: 'rate_limited', message: 'Too many requests' },
      }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
      })
    }
    if (state.mapsHqMode === 'error')
      return new Response('upstream error', { status: 503 })
    if (state.mapsHqMode === 'empty')
      return Response.json({ results: [] })

    if (url.pathname === '/v1/reverse') {
      return Response.json({
        results: [{
          text: 'Freiburg, Baden-Wuerttemberg, Germany',
          center: { lat: 47.999, lng: 7.8421 },
          placeType: 'place',
          properties: {
            city: 'Freiburg',
            state: 'Baden-Wuerttemberg',
            country: 'Germany',
            countrycode: 'DE',
          },
        }],
      })
    }

    const types = url.searchParams.get('types') ?? ''
    if (types.includes('place')) {
      return Response.json({
        results: [{
          text: 'Billerbeck, North Rhine-Westphalia, Germany',
          center: { lat: 51.9781, lng: 7.2952 },
          placeType: 'place',
          properties: {
            name: 'Billerbeck',
            state: 'North Rhine-Westphalia',
            country: 'Germany',
            countrycode: 'DE',
          },
        }],
      })
    }

    return Response.json({
      results: [{
        text: '742 Evergreen Terrace, Springfield, 62704',
        center: { lat: 39.7817, lng: -89.6501 },
        placeType: 'address',
        properties: {
          housenumber: '742',
          street: 'Evergreen Terrace',
          city: 'Springfield',
          postcode: '62704',
          countrycode: 'US',
        },
      }],
    })
  },
})

const photonServer = Bun.serve({
  port: 0,
  async fetch(req) {
    state.hits.photon += 1
    const url = new URL(req.url)

    if (state.photonMode === 'timeout') {
      await stall(400)
      return Response.json({ features: [] })
    }
    if (state.photonMode === 'error')
      return new Response('photon down', { status: 503 })
    if (state.photonMode === 'empty')
      return Response.json({ features: [] })

    if (url.pathname === '/reverse') {
      return Response.json({
        features: [{
          geometry: { type: 'Point', coordinates: [7.8421, 47.999] },
          properties: {
            city: 'Freiburg',
            state: 'Baden-Wuerttemberg',
            country: 'Germany',
            countrycode: 'DE',
          },
        }],
      })
    }

    const q = (url.searchParams.get('q') ?? '').toLowerCase()
    if (q.includes('billerbeck')) {
      return Response.json({
        features: [{
          geometry: { type: 'Point', coordinates: [7.2952, 51.9781] },
          properties: {
            name: 'Billerbeck',
            state: 'North Rhine-Westphalia',
            country: 'Germany',
            countrycode: 'DE',
            osm_key: 'place',
            osm_value: 'town',
          },
        }],
      })
    }

    return Response.json({
      features: [{
        geometry: { type: 'Point', coordinates: [-89.6502, 39.7818] },
        properties: {
          housenumber: '742',
          street: 'Evergreen Terrace',
          city: 'Springfield',
          postcode: '62704',
          countrycode: 'US',
        },
      }],
    })
  },
})

const nominatimServer = Bun.serve({
  port: 0,
  async fetch(req) {
    state.hits.nominatim += 1
    const url = new URL(req.url)

    if (state.nominatimMode === 'error')
      return new Response('nominatim down', { status: 503 })
    if (state.nominatimMode === 'empty')
      return Response.json(url.pathname === '/reverse' ? {} : [])

    if (url.pathname === '/reverse') {
      return Response.json({
        lat: '47.999',
        lon: '7.8421',
        display_name: 'Freiburg, Baden-Wuerttemberg, Germany',
        class: 'place',
        type: 'city',
        address: {
          city: 'Freiburg',
          state: 'Baden-Wuerttemberg',
          country: 'Germany',
          country_code: 'de',
        },
      })
    }

    const q = (url.searchParams.get('q') ?? '').toLowerCase()
    if (q.includes('billerbeck')) {
      return Response.json([{
        lat: '51.9781',
        lon: '7.2952',
        display_name: 'Billerbeck, North Rhine-Westphalia, Germany',
        class: 'place',
        type: 'town',
        address: {
          town: 'Billerbeck',
          state: 'North Rhine-Westphalia',
          country: 'Germany',
          country_code: 'de',
        },
      }])
    }

    return Response.json([{
      lat: '39.7819',
      lon: '-89.6503',
      display_name: '742, Evergreen Terrace, Springfield, 62704, United States',
      class: 'place',
      type: 'house',
      address: {
        house_number: '742',
        road: 'Evergreen Terrace',
        city: 'Springfield',
        postcode: '62704',
        country_code: 'us',
      },
    }])
  },
})

const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'MAPSHQ_KEY',
  'MAPSHQ_API_KEY',
  'MAPSHQ_API_URL',
  'MAPSHQ_URL',
  'TIPAMI_PHOTON_URL',
  'TIPAMI_NOMINATIM_URL',
  'TIPAMI_ENABLE_OPEN_GEOCODER',
  'TIPAMI_GEOCODER_TIMEOUT_MS',
] as const

describe('MapsHQ geocoder chain with Photon and Nominatim fallback (#411)', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS)
      savedEnv[key] = process.env[key]

    state.mapsHqMode = 'ok'
    state.photonMode = 'ok'
    state.nominatimMode = 'ok'
    state.hits = { mapshq: 0, photon: 0, nominatim: 0 }
    state.lastMapsHqKey = null

    process.env.MAPSHQ_KEY = 'mhq_test_secret_key'
    delete process.env.MAPSHQ_API_KEY
    process.env.MAPSHQ_API_URL = `http://127.0.0.1:${mapsHqServer.port}`
    delete process.env.MAPSHQ_URL
    process.env.TIPAMI_PHOTON_URL = `http://127.0.0.1:${photonServer.port}`
    process.env.TIPAMI_NOMINATIM_URL = `http://127.0.0.1:${nominatimServer.port}`
    process.env.TIPAMI_ENABLE_OPEN_GEOCODER = 'true'
    process.env.TIPAMI_GEOCODER_TIMEOUT_MS = '120'

    resetOpenGeocoder()
    clearLocationGeocodeCache()
  })

  afterEach(() => {
    for (const t of state.timers)
      clearTimeout(t)
    state.timers.clear()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined)
        delete process.env[key]
      else
        process.env[key] = savedEnv[key]
    }
    resetOpenGeocoder()
    clearLocationGeocodeCache()
  })

  afterAll(() => {
    mapsHqServer.stop(true)
    photonServer.stop(true)
    nominatimServer.stop(true)
  })

  test('uses MapsHQ first when key is set for address, town search, and reverse geocoding without logging typed addresses', async () => {
    const infoSpy = spyOn(log, 'info')
    try {
      const address = await addressFromRegistry('springfield', {
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
      })
      expect(address).toEqual({
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
        latitude: 39.7817,
        longitude: -89.6501,
      })
      expect(state.lastMapsHqKey).toBe('mhq_test_secret_key')
      expect(state.hits).toEqual({ mapshq: 1, photon: 0, nominatim: 0 })

      const towns = await searchLocations('Billerbeck', { allowRemote: true })
      expect(towns.some(t => t.name === 'Billerbeck' && t.countryCode === 'DE' && t.source === 'geocoder')).toBe(true)
      expect(state.hits).toEqual({ mapshq: 2, photon: 0, nominatim: 0 })

      const detected = await detectVisitorLocation({
        latitude: 47.999,
        longitude: 7.8421,
        allowRemote: true,
      })
      expect(detected.source).toBe('gps')
      expect(detected.region.name).toBe('Freiburg')
      expect(detected.region.countryCode).toBe('DE')
      expect(state.hits).toEqual({ mapshq: 3, photon: 0, nominatim: 0 })

      const geocoderLogs = infoSpy.mock.calls.filter(call => call[0] === '[tipami:geocoder] resolved')
      expect(geocoderLogs).toHaveLength(3)
      expect(geocoderLogs.map(call => call[1])).toEqual([
        { operation: 'search', caller: 'address_registry', source: 'mapshq', fallback: false, configuredMapsHq: true, resultCount: 1 },
        { operation: 'search', caller: 'location_search', source: 'mapshq', fallback: false, configuredMapsHq: true, resultCount: 1 },
        { operation: 'reverse', caller: 'location_reverse', source: 'mapshq', fallback: false, configuredMapsHq: true, resultCount: 1 },
      ])

      const serializedLogs = JSON.stringify(geocoderLogs)
      expect(serializedLogs).not.toContain('Evergreen')
      expect(serializedLogs).not.toContain('742')
      expect(serializedLogs).not.toContain('Springfield')
      expect(serializedLogs).not.toContain('Billerbeck')
      expect(serializedLogs).not.toContain('Freiburg')
      expect(serializedLogs).not.toContain('47.999')
    }
    finally {
      infoSpy.mockRestore()
    }
  })

  test('falls through to Photon and then Nominatim when MapsHQ times out', async () => {
    const infoSpy = spyOn(log, 'info')
    try {
      state.mapsHqMode = 'timeout'
      const fromPhoton = await addressFromRegistry('springfield', {
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
      })
      expect(fromPhoton?.latitude).toBe(39.7818)
      expect(state.hits).toEqual({ mapshq: 1, photon: 1, nominatim: 0 })

      state.photonMode = 'error'
      const fromNominatim = await addressFromRegistry('springfield', {
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
      })
      expect(fromNominatim?.latitude).toBe(39.7819)
      expect(state.hits).toEqual({ mapshq: 2, photon: 2, nominatim: 1 })

      const towns = await searchLocations('Billerbeck', { allowRemote: true })
      expect(towns.some(t => t.name === 'Billerbeck' && t.source === 'geocoder')).toBe(true)

      const detected = await detectVisitorLocation({
        latitude: 47.999,
        longitude: 7.8421,
        allowRemote: true,
      })
      expect(detected.region.name).toBe('Freiburg')

      const geocoderLogs = infoSpy.mock.calls.filter(call => call[0] === '[tipami:geocoder] resolved')
      expect(geocoderLogs.map(call => (call[1] as Record<string, unknown>).source)).toEqual([
        'photon',
        'nominatim',
        'nominatim',
        'nominatim',
      ])
      expect(geocoderLogs.every(call => (call[1] as Record<string, unknown>).fallback === true)).toBe(true)
    }
    finally {
      infoSpy.mockRestore()
    }
  })

  test('falls through when MapsHQ is rate limited and skips MapsHQ during its Retry-After window', async () => {
    const infoSpy = spyOn(log, 'info')
    try {
      state.mapsHqMode = 'rate_limit'

      const first = await addressFromRegistry('springfield', {
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
      })
      expect(first?.latitude).toBe(39.7818)
      expect(state.hits).toEqual({ mapshq: 1, photon: 1, nominatim: 0 })

      // Second lookup happens inside the 5s Retry-After window: MapsHQ is skipped cleanly.
      const towns = await searchLocations('Billerbeck', { allowRemote: true })
      expect(towns.some(t => t.name === 'Billerbeck' && t.source === 'geocoder')).toBe(true)
      expect(state.hits).toEqual({ mapshq: 1, photon: 2, nominatim: 0 })

      const geocoderLogs = infoSpy.mock.calls.filter(call => call[0] === '[tipami:geocoder] resolved')
      expect(geocoderLogs).toHaveLength(2)
      expect(geocoderLogs[0]?.[1]).toMatchObject({ source: 'photon', fallback: true, configuredMapsHq: true })
      expect(geocoderLogs[1]?.[1]).toMatchObject({ source: 'photon', fallback: true, configuredMapsHq: true })
    }
    finally {
      infoSpy.mockRestore()
    }
  })

  test('skips MapsHQ completely when no key is set and uses Photon then Nominatim', async () => {
    delete process.env.MAPSHQ_KEY
    delete process.env.MAPSHQ_API_KEY
    resetOpenGeocoder()

    const infoSpy = spyOn(log, 'info')
    try {
      const fromPhoton = await addressFromRegistry('springfield', {
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
      })
      expect(fromPhoton?.latitude).toBe(39.7818)
      expect(state.hits).toEqual({ mapshq: 0, photon: 1, nominatim: 0 })

      state.photonMode = 'empty'
      const fromNominatim = await addressFromRegistry('springfield', {
        line: '742 Evergreen Terrace',
        city: 'Springfield',
        postalCode: '62704',
      })
      expect(fromNominatim?.latitude).toBe(39.7819)
      expect(state.hits).toEqual({ mapshq: 0, photon: 2, nominatim: 1 })

      const geocoderLogs = infoSpy.mock.calls.filter(call => call[0] === '[tipami:geocoder] resolved')
      expect(geocoderLogs.map(call => call[1])).toEqual([
        { operation: 'search', caller: 'address_registry', source: 'photon', fallback: false, configuredMapsHq: false, resultCount: 1 },
        { operation: 'search', caller: 'address_registry', source: 'nominatim', fallback: false, configuredMapsHq: false, resultCount: 1 },
      ])
    }
    finally {
      infoSpy.mockRestore()
    }
  })

  test('keeps county address files ahead of the open geocoder where they exist', async () => {
    // 10120 Yerba Buena Road, Malibu, 90265 lives in app/Data/ventura-addresses.sqlite3.
    const verified = await addressFromRegistry('los-angeles', {
      line: '10120 Yerba Buena Road',
      city: 'Malibu',
      postalCode: '90265',
    })
    expect(verified).not.toBeNull()
    expect(verified?.postalCode).toBe('90265')
    expect(state.hits).toEqual({ mapshq: 0, photon: 0, nominatim: 0 })
  })
})
