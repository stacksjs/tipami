import { resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { processDirectives } from '@stacksjs/stx'
import { loadAttributionSummary } from '../../app/Actions/Business/attribution'
import server from '../../config/server'
import { factory, refreshDatabase } from '../support/database'

installRequestScope()

const database = refreshDatabase({ auth: true })
const root = resolve('resources')

async function renderView(view: 'data-sources', locale: 'en' | 'de' | 'nl'): Promise<string> {
  const prefix = locale === 'en' ? '' : `/${locale}`
  enterRequestScope(new Request(`https://tipami.test${prefix}/${view}`)).locale = locale
  const filename = resolve(root, 'views', `${view}.stx`)
  return await processDirectives(await Bun.file(filename).text(), { __stx_inject_css: false }, filename, {
    root,
    partialsDir: resolve(root, 'partials'),
    componentsDir: resolve(root, 'components'),
    buildMode: 'compile',
    cache: false,
  }, new Set())
}

describe('data sources and attribution page', () => {
  test('counts active listings by source and active photo credits while excluding soft-deleted places', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'attr-la', name: 'Los Angeles', currency: 'usd' })])
    const [osmId, fsqId, curatedId, partnerId, deletedId] = database.seed('businesses', [
      factory.business({ slug: 'osm-cafe', name: 'OSM Cafe', market_id: marketId, source: 'osm' }),
      factory.business({ slug: 'fsq-bakery', name: 'FSQ Bakery', market_id: marketId, source: 'fsq' }),
      factory.business({ slug: 'curated-farm', name: 'Curated Farm', market_id: marketId, source: 'curated' }),
      factory.business({ slug: 'partner-bistro', name: 'Partner Bistro', market_id: marketId, source: 'partner', is_partner: 1 }),
      factory.business({ slug: 'removed-diner', name: 'Removed Diner', market_id: marketId, source: 'fsq', deleted_at: '2026-12-01T00:00:00.000Z' }),
    ])

    database.seed('business_photos', [
      { business_id: osmId, url: '/images/a.jpg', credit: '  Alice Photographer / CC BY 4.0  ', position: 0 },
      { business_id: fsqId, url: '/images/b.jpg', credit: 'Alice Photographer / CC BY 4.0', position: 0 },
      { business_id: curatedId, url: '/images/c.jpg', credit: 'Bob Studio / CC0', position: 0 },
      { business_id: partnerId, url: '/images/d.jpg', credit: '   ', position: 0 },
      { business_id: deletedId, url: '/images/e.jpg', credit: 'Hidden Deleted Credit', position: 0 },
    ])

    enterRequestScope(new Request('https://tipami.test/data-sources')).locale = 'en'
    const summary = await loadAttributionSummary('en')

    expect(summary.hasLiveData).toBe(true)
    expect(summary.totalListings).toBe(4)
    expect(summary.sources.map(item => ({ source: item.source, count: item.count, license: item.license }))).toEqual([
      { source: 'osm', count: 1, license: 'ODbL' },
      { source: 'fsq', count: 1, license: 'Apache 2.0' },
      { source: 'curated', count: 1, license: null },
      { source: 'partner', count: 1, license: null },
    ])

    expect(summary.totalCreditedPhotos).toBe(3)
    expect(summary.photoCredits.map(item => ({ credit: item.credit, count: item.count }))).toEqual([
      { credit: 'Alice Photographer / CC BY 4.0', count: 2 },
      { credit: 'Bob Studio / CC0', count: 1 },
    ])
  })

  test.each([
    ['en', 'data-sources', 'Data sources and attribution', 'Foursquare OS Places', '© OpenStreetMap contributors'],
    ['de', 'data-sources', 'Datenquellen und Nachweise', 'Foursquare OS Places', '© OpenStreetMap-Mitwirkende'],
    ['nl', 'data-sources', 'Gegevensbronnen en bronvermelding', 'Foursquare OS Places', '© OpenStreetMap-bijdragers'],
  ] as const)('compiles %s %s with live sources, Foursquare, OpenStreetMap, OpenMapTiles, and photo credits', async (locale, view, heading, fsqHeading, osmCredit) => {
    const [marketId] = database.seed('markets', [factory.market({ slug: `view-${locale}-${view}`, currency: 'eur' })])
    const [activeBizId, deletedBizId] = database.seed('businesses', [
      factory.business({ slug: `active-${locale}-${view}`, market_id: marketId, source: 'fsq' }),
      factory.business({ slug: `deleted-${locale}-${view}`, market_id: marketId, source: 'osm', deleted_at: '2026-12-01T00:00:00.000Z' }),
    ])
    database.seed('business_photos', [
      { business_id: activeBizId, url: '/images/live.jpg', credit: 'Studio Tipami / CC BY-SA 4.0', position: 0 },
      { business_id: deletedBizId, url: '/images/gone.jpg', credit: 'Removed Studio Credit', position: 0 },
    ])

    const html = await renderView(view, locale)

    expect(html).toContain(`<html lang="${locale}">`)
    const article = html.match(/<article\b[\s\S]*?<\/article>/)?.[0]
    expect(article).toContain(`>${heading}</h1>`)
    expect(article).toContain(`>${fsqHeading}</h2>`)
    expect(article).toContain(osmCredit)
    expect(article).toContain('https://opensource.foursquare.com/os-places/')
    expect(article).toContain('https://www.apache.org/licenses/LICENSE-2.0')
    expect(article).toContain('https://www.openstreetmap.org/copyright')
    expect(article).toContain('https://openmaptiles.org/')
    expect(article).toContain('https://project-osrm.org/')
    expect(article).toContain('Studio Tipami / CC BY-SA 4.0')
    expect(article).not.toContain('Removed Studio Credit')
    expect(article?.match(/<section>/g)).toHaveLength(5)
  })

  test('/attribution, the old address of the same page, redirects to it in every language', () => {
    const redirects = server.redirects as Record<string, string>
    expect(redirects['/attribution']).toBe('/data-sources')
    expect(redirects['/de/attribution']).toBe('/de/data-sources')
    expect(redirects['/nl/attribution']).toBe('/nl/data-sources')
  })
})
