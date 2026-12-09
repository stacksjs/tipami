import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { crossCheckFoursquareDirectory, mapFoursquareCategory, readFoursquareExtract } from '../../app/Actions/Admin/foursquare-crosscheck'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

describe('Foursquare OS Places cross-check', () => {
  test('maps Foursquare category labels onto Tipami directory types and skips non-food POIs', () => {
    expect(mapFoursquareCategory(['Retail > Food and Beverage Retail > Farmers Market'])).toBe('farm')
    expect(mapFoursquareCategory(['Dining and Drinking > Bakery'])).toBe('bakery')
    expect(mapFoursquareCategory(['Dining and Drinking > Cafe, Coffee, and Tea House > Coffee Shop'])).toBe('cafe')
    expect(mapFoursquareCategory(['Retail > Food and Beverage Retail > Organic Grocery'])).toBe('grocery')
    expect(mapFoursquareCategory(['Dining and Drinking > Restaurant > Mexican Restaurant'])).toBe('restaurant')
    expect(mapFoursquareCategory(['Travel and Transportation > Lodging > Hotel'])).toBeNull()
    expect(mapFoursquareCategory(['Landmarks and Outdoors > Park'])).toBeNull()
    expect(mapFoursquareCategory([])).toBeNull()
  })

  test('parses JSON, NDJSON, and CSV extracts while filtering out-of-bounds and non-food rows', () => {
    const jsonInput = JSON.stringify({
      releaseDate: '2026-11-17',
      places: [
        {
          fsq_place_id: 'fsq_sm_1', name: 'Gjusta', latitude: 33.9954, longitude: -118.4733,
          address: '320 Sunset Ave', locality: 'Venice', postcode: '90291',
          fsq_category_labels: ['Dining and Drinking > Bakery'], date_closed: null,
        },
        {
          fsq_place_id: 'fsq_sm_1', name: 'Gjusta Duplicate', latitude: 33.9954, longitude: -118.4733,
          fsq_category_labels: ['Dining and Drinking > Bakery'],
        },
        {
          fsq_place_id: 'fsq_nonfood', name: 'Beach Hotel', latitude: 33.995, longitude: -118.473,
          fsq_category_labels: ['Travel and Transportation > Hotel'],
        },
        {
          fsq_place_id: 'fsq_oob', name: 'New York Bagels', latitude: 40.7128, longitude: -74.006,
          fsq_category_labels: ['Dining and Drinking > Bakery'],
        },
      ],
    })
    const parsedJson = readFoursquareExtract(jsonInput, 'los-angeles')
    expect(parsedJson).toMatchObject({
      region: 'los-angeles', releaseDate: '2026-11-17', totalRows: 4, ignoredNonFood: 1, ignoredOutOfBounds: 1,
    })
    expect(parsedJson.places).toHaveLength(1)
    expect(parsedJson.places[0]).toMatchObject({ fsqPlaceId: 'fsq_sm_1', type: 'bakery', city: 'Venice', postalCode: '90291' })

    const ndjsonInput = [
      JSON.stringify({
        fsq_place_id: 'fsq_nd_1', name: 'Menotti Coffee Stop', latitude: 33.987, longitude: -118.472,
        address: '56 Windward Ave', locality: 'Venice', postcode: '90291',
        fsq_category_labels: '["Dining and Drinking > Coffee Shop"]',
      }),
      JSON.stringify({
        fsq_place_id: 'fsq_nd_2', name: 'Santa Monica Farmers Market', latitude: 34.016, longitude: -118.496,
        address: 'Arizona Ave', locality: 'Santa Monica', postcode: '90401',
        fsq_category_labels: '["Retail > Farmers Market"]',
      }),
    ].join('\n')
    const parsedNdjson = readFoursquareExtract(ndjsonInput, 'los-angeles')
    expect(parsedNdjson.places.map(p => [p.fsqPlaceId, p.type])).toEqual([
      ['fsq_nd_1', 'cafe'],
      ['fsq_nd_2', 'farm'],
    ])

    const csvInput = [
      'fsq_place_id,name,latitude,longitude,address,locality,postcode,fsq_category_labels,date_closed',
      'fsq_csv_1,"Caffe Luxxe",34.025,-118.498,"925 Montana Ave","Santa Monica",90403,"Dining and Drinking > Coffee Shop",',
      'fsq_csv_2,"Old Diner",34.015,-118.492,"100 Ocean Ave","Santa Monica",90401,"Dining and Drinking > Diner",2026-10-01',
    ].join('\n')
    const parsedCsv = readFoursquareExtract(csvInput, 'los-angeles', 'csv')
    expect(parsedCsv.places).toMatchObject([
      { fsqPlaceId: 'fsq_csv_1', name: 'Caffe Luxxe', type: 'cafe', dateClosed: null },
      { fsqPlaceId: 'fsq_csv_2', name: 'Old Diner', type: 'restaurant', dateClosed: '2026-10-01' },
    ])

    expect(() => readFoursquareExtract('[]', 'los-angeles')).toThrow('no rows')
    expect(() => readFoursquareExtract('[{"fsq_place_id":"1","name":"X","latitude":34,"longitude":-118}]', 'nowhere')).toThrow('Unknown region')
  })

  test('cross-checks active, drifted, closed, protected, ambiguous, and missing listings without mutating the database', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
    const [confirmedId, driftedId, closedId, partnerId, claimedId, hiddenId, ambigA, ambigB] = database.seed('businesses', [
      factory.business({ market_id: marketId, slug: 'steady-cafe', name: 'Steady Café', source: 'osm', source_id: 'node/101', address: '100 Main St', postal_code: '90401', latitude: 34.0100, longitude: -118.4900 }),
      factory.business({ market_id: marketId, slug: 'drifted-bistro', name: 'Drifted Bistro', source: 'osm', source_id: 'node/102', address: '200 Old Rd', postal_code: '90401', latitude: 34.0120, longitude: -118.4910 }),
      factory.business({ market_id: marketId, slug: 'closed-tacos', name: 'Closed Tacos', source: 'osm', source_id: 'node/103', address: '300 Lincoln Blvd', postal_code: '90405', latitude: 34.0140, longitude: -118.4850 }),
      factory.business({ market_id: marketId, slug: 'partner-kitchen', name: 'Partner Kitchen', is_partner: 1, source: 'curated', source_id: '', address: '400 Ocean Ave', latitude: 34.0160, longitude: -118.4950 }),
      factory.business({ market_id: marketId, slug: 'claimed-bakery', name: 'Claimed Bakery', is_claimed: 1, source: 'osm', source_id: 'node/105', address: '500 Wilshire Blvd', latitude: 34.0180, longitude: -118.4930 }),
      factory.business({ market_id: marketId, slug: 'hidden-spot', name: 'Hidden Spot', deleted_at: '2026-11-01', source: 'osm', source_id: 'node/106', address: '600 Pico Blvd', latitude: 34.0090, longitude: -118.4820 }),
      factory.business({ market_id: marketId, slug: 'twin-deli-1', name: 'Twin Deli', source: 'osm', source_id: 'node/107', address: '700 Broadway', latitude: 34.0150, longitude: -118.4880 }),
      factory.business({ market_id: marketId, slug: 'twin-deli-2', name: 'Twin Deli', source: 'osm', source_id: 'node/108', address: '702 Broadway', latitude: 34.0151, longitude: -118.4881 }),
    ])
    database.seed('claims', [{
      uuid: randomUUID(), business_id: claimedId, status: 'pending', claimant_name: 'Owner', claimant_email: 'owner@example.invalid', message: '',
    }])

    const extract = readFoursquareExtract(JSON.stringify({
      releaseDate: '2026-11-17',
      places: [
        { fsq_place_id: 'fsq_1', name: 'Steady Cafe', latitude: 34.0100, longitude: -118.4900, address: '100 Main St', postcode: '90401', fsq_category_labels: ['Dining and Drinking > Coffee Shop'] },
        { fsq_place_id: 'fsq_2', name: 'Drifted Bistro', latitude: 34.0124, longitude: -118.4910, address: '202 New Rd', postcode: '90402', fsq_category_labels: ['Dining and Drinking > Bistro'] },
        { fsq_place_id: 'fsq_3', name: 'Closed Tacos', latitude: 34.0140, longitude: -118.4850, address: '300 Lincoln Blvd', postcode: '90405', fsq_category_labels: ['Dining and Drinking > Taqueria'], date_closed: '2026-10-15' },
        { fsq_place_id: 'fsq_4', name: 'Partner Kitchen', latitude: 34.0160, longitude: -118.4950, address: '400 Ocean Ave', fsq_category_labels: ['Dining and Drinking > Restaurant'], date_closed: '2026-10-01' },
        { fsq_place_id: 'fsq_5', name: 'Claimed Bakery', latitude: 34.0180, longitude: -118.4930, address: '500 Wilshire Blvd', fsq_category_labels: ['Dining and Drinking > Bakery'] },
        { fsq_place_id: 'fsq_6', name: 'Hidden Spot', latitude: 34.0090, longitude: -118.4820, address: '600 Pico Blvd', fsq_category_labels: ['Dining and Drinking > Cafe'] },
        { fsq_place_id: 'fsq_7', name: 'Twin Deli', latitude: 34.0150, longitude: -118.4880, address: '700 Broadway', fsq_category_labels: ['Retail > Deli'] },
        { fsq_place_id: 'fsq_8', name: 'Brand New Ramen', latitude: 34.0200, longitude: -118.4800, address: '800 Santa Monica Blvd', postcode: '90401', fsq_category_labels: ['Dining and Drinking > Ramen Restaurant'] },
        { fsq_place_id: 'fsq_9', name: 'Already Gone Place', latitude: 34.0210, longitude: -118.4810, address: '900 Santa Monica Blvd', fsq_category_labels: ['Dining and Drinking > Restaurant'], date_closed: '2025-05-01' },
      ],
    }), 'los-angeles')

    const report = await crossCheckFoursquareDirectory(extract)
    const repeat = await crossCheckFoursquareDirectory(extract)
    expect(report.revision).toBe(repeat.revision)

    expect(report.summary).toEqual({
      totalRows: 9,
      inScopeFoodPlaces: 9,
      ignoredNonFood: 0,
      ignoredOutOfBounds: 0,
      confirmed: 2,
      withLocationDrift: 1,
      closedCandidates: 1,
      protected: 3,
      ambiguous: 1,
      missingFromDirectory: 1,
    })

    expect(report.confirmed).toMatchObject([
      { fsqPlaceId: 'fsq_1', businessId: confirmedId, drift: { addressChanged: false, postalCodeChanged: false, distanceMeters: 0 } },
      { fsqPlaceId: 'fsq_2', businessId: driftedId, drift: { addressChanged: true, postalCodeChanged: true } },
    ])
    expect(report.confirmed[1]!.drift.distanceMeters).toBeGreaterThan(25)

    expect(report.closedCandidates).toMatchObject([
      { fsqPlaceId: 'fsq_3', businessId: closedId, businessSlug: 'closed-tacos', fsqDateClosed: '2026-10-15' },
    ])

    expect(report.protected).toMatchObject([
      { fsqPlaceId: 'fsq_4', businessId: partnerId, reason: 'partner merchant' },
      { fsqPlaceId: 'fsq_5', businessId: claimedId, reason: 'claimed listing' },
      { fsqPlaceId: 'fsq_6', businessId: hiddenId, reason: 'hidden listing' },
    ])

    expect(report.ambiguous).toMatchObject([{
      fsqPlaceId: 'fsq_7',
      candidates: [
        { businessId: ambigA, slug: 'twin-deli-1' },
        { businessId: ambigB, slug: 'twin-deli-2' },
      ],
    }])

    // Only active missing places are suggested; closed places not in Tipami are omitted.
    expect(report.missingFromDirectory).toMatchObject([
      { fsqPlaceId: 'fsq_8', name: 'Brand New Ramen', type: 'restaurant', postalCode: '90401' },
    ])

    // Read-only invariant: zero database mutations occurred.
    assertDatabaseCount('businesses', 8)
    assertDatabaseHas('businesses', { id: closedId, deleted_at: null })
    assertDatabaseHas('businesses', { id: driftedId, address: '200 Old Rd', postal_code: '90401' })
  })
})
