import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { inferCountryCodeFromCoords, resolveRegion } from '../../app/Actions/Business/regions'
import { requestRoadRoute, resetRoadRoutingState } from '../../app/Actions/Delivery/road-routing'
import { setPushTransportForTests } from '../../app/Actions/Notify/dispatch'
import { refreshDatabase } from '../support/database'

/** Region and country inference, and the road router failing fast. */

refreshDatabase()

describe('maps, regions and routing', () => {
  beforeEach(() => {
    resetRoadRoutingState()
  })

  afterEach(() => {
    setPushTransportForTests(null)
    resetRoadRoutingState()
  })

  test('region country inference distinguishes NL/CH/AT from DE and resolves nl locale to Amsterdam', () => {
    expect(inferCountryCodeFromCoords(52.3676, 4.9041)).toBe('NL')
    expect(inferCountryCodeFromCoords(47.3769, 8.5417)).toBe('CH')
    expect(inferCountryCodeFromCoords(48.2082, 16.3738)).toBe('AT')
    expect(inferCountryCodeFromCoords(52.52, 13.405)).toBe('DE')
    expect(resolveRegion({}, 'nl').slug).toBe('amsterdam')
  })

  test('road routing circuit breaker returns null quickly after unreachable engine failure', async () => {
    const leg = {
      id: 999,
      from: { latitude: 34.05, longitude: -118.25 },
      to: { latitude: 34.06, longitude: -118.24 },
      origin: 'http://127.0.0.1:1',
      profile: 'car' as const,
    }
    const result = await requestRoadRoute(leg)
    expect(result).toBeNull()
  })

  test('inferCountryCodeFromCoords classifies German NRW cities as DE', () => {
    expect(inferCountryCodeFromCoords(51.2562, 7.1508)).toBe('DE') // Wuppertal
    expect(inferCountryCodeFromCoords(51.9556, 7.0053)).toBe('DE') // Gescher
    expect(inferCountryCodeFromCoords(51.2277, 6.7735)).toBe('DE') // Dusseldorf
    expect(inferCountryCodeFromCoords(50.9375, 6.9603)).toBe('DE') // Cologne
    expect(inferCountryCodeFromCoords(52.3676, 4.9041)).toBe('NL') // Amsterdam
  })
})
