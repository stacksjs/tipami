import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { db } from '@stacksjs/database/runtime'
import { compileScreenSource } from '@stacksjs/stx/native'
import { mailFake } from '@stacksjs/testing'
import { describe, expect, test } from 'bun:test'
import { detectVisitorLocation, searchLocations } from '../../app/Actions/Business/locations'
import {
  currencySymbol,
  detectLocationFromHeaders,
  parseLocationCookie,
  REGIONS,
  regionBySlug,
  resolveVisitorRegion,
  serializeLocationCookie,
} from '../../app/Actions/Business/regions'
import { searchBusinessPage } from '../../app/Actions/Business/search'
import {
  claims,
  decideClaim,
  emailMatchesBusinessDomain,
  searchClaimableBusinesses,
  submitClaim,
  submitNewBusinessAndClaim,
} from '../../app/Actions/Claim/claims'
import { ALL_BUSINESSES } from '../../database/data/businesses'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

describe('Global visitor locations, expanded restaurants, Uber Eats filters, and self-serve claiming', () => {
  test('global location engine resolves any city and country via coordinates, cookies, or CDN headers', async () => {
    expect(REGIONS.map(r => r.slug)).toEqual(['los-angeles', 'wuppertal', 'gescher', 'nottuln'])

    // Explicit coordinates for any city & country worldwide
    const tokyo = resolveVisitorRegion({
      query: { lat: '35.6762', lng: '139.6503', city: 'Tokyo', country: 'JP' },
    })
    expect(tokyo.name).toBe('Tokyo')
    expect(tokyo.countryCode).toBe('JP')
    expect(currencySymbol(tokyo)).toBe('¥')
    expect(tokyo.isCustom).toBe(true)

    // Global preset slug resolution
    const london = regionBySlug('london')
    expect(london?.name).toBe('London')
    expect(london?.countryCode).toBe('GB')
    expect(currencySymbol(london!)).toBe('£')

    // Cookie round-trip
    const encoded = serializeLocationCookie({
      name: 'Amsterdam',
      countryCode: 'NL',
      countryName: 'Netherlands',
      latitude: 52.3676,
      longitude: 4.9041,
      currency: 'eur',
    })
    const parsed = parseLocationCookie(encoded)
    expect(parsed?.name).toBe('Amsterdam')
    expect(parsed?.countryCode).toBe('NL')
    const fromCookie = resolveVisitorRegion({ cookie: encoded })
    expect(fromCookie.name).toBe('Amsterdam')
    expect(currencySymbol(fromCookie)).toBe('€')

    // Edge / CDN geo headers (Cloudflare / Vercel)
    const fromHeaders = detectLocationFromHeaders({
      'cf-ipcity': 'Zurich',
      'cf-ipcountry': 'CH',
      'cf-iplatitude': '47.3769',
      'cf-iplongitude': '8.5417',
    })
    expect(fromHeaders?.name).toBe('Zurich')
    expect(fromHeaders?.countryCode).toBe('CH')
    expect(currencySymbol(fromHeaders!)).toBe('CHF ')

    // Location search finds featured hubs, global presets, and directory cities offline
    const nottulnHits = await searchLocations('nottuln', { allowRemote: false })
    expect(nottulnHits.some(h => h.slug === 'nottuln' && h.countryCode === 'DE')).toBe(true)

    const globalHits = await searchLocations('tokyo', { allowRemote: false })
    expect(globalHits.some(h => h.slug === 'tokyo' && h.countryCode === 'JP')).toBe(true)

    const detected = await detectVisitorLocation({
      latitude: 51.9286,
      longitude: 7.3536,
      allowRemote: false,
    })
    expect(detected.region.slug).toBe('nottuln')
    expect(detected.source).toBe('gps')
  })

  test('expanded seed dataset covers Santa Monica, Gescher, Nottuln (NRW), and Wuppertal areas cleanly', () => {
    const santaMonica = ALL_BUSINESSES.filter(b => b.city.toLowerCase().includes('santa monica'))
    const wuppertal = ALL_BUSINESSES.filter(b => b.region === 'wuppertal')
    const gescher = ALL_BUSINESSES.filter(b => b.region === 'gescher')
    const nottuln = ALL_BUSINESSES.filter(b => b.region === 'nottuln')

    expect(santaMonica.length).toBeGreaterThanOrEqual(120)
    expect(wuppertal.length).toBeGreaterThanOrEqual(200)
    expect(gescher.length).toBeGreaterThanOrEqual(70)
    expect(nottuln.length).toBeGreaterThanOrEqual(60)

    // Existing release slugs stay intact
    const slugs = new Set(ALL_BUSINESSES.map(b => b.slug))
    expect(slugs.has('sushistop-sawtelle-north')).toBe(true)
    expect(slugs.has('tsujita-ramen')).toBe(true)
    expect(slugs.has('wuppertal-cafe-moritz')).toBe(true)
    expect(slugs.has('gasthaus-am-stiftsplatz')).toBe(true)
    expect(slugs.has('ocean-park-taqueria')).toBe(true)
  })

  test('searchBusinessPage supports Uber Eats-style delivery fee, ETA, dietary, promo, and fastest/fee sorts', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'nrw-filter-test', currency: 'eur' })])
    const [fastVeganId, slowExpensiveId] = database.seed('businesses', [
      factory.business({
        slug: 'stever-vegan-fast',
        name: 'Stever Vegan Fast',
        city: 'Nottuln',
        latitude: 51.9286,
        longitude: 7.3536,
        is_partner: 1,
        offers_delivery: 1,
        prep_time_minutes: 10,
        price_tier: 1,
        rating_average: 4.8,
        rating_count: 24,
        market_id: marketId,
      }),
      factory.business({
        slug: 'far-slow-grill',
        name: 'Far Slow Grill',
        city: 'Nottuln',
        latitude: 51.985,
        longitude: 7.45,
        is_partner: 1,
        offers_delivery: 1,
        prep_time_minutes: 40,
        price_tier: 4,
        rating_average: 4.1,
        rating_count: 10,
        market_id: marketId,
      }),
    ])

    const [catId] = database.seed('categories', [{
      uuid: crypto.randomUUID(),
      name: 'Mains',
      slug: `mains-${Math.random().toString(36).slice(2, 8)}`,
      is_active: 1,
      display_order: 1,
    }])
    database.seed('products', [{
      uuid: crypto.randomUUID(),
      business_id: fastVeganId,
      category_id: catId,
      name: 'Baumberger Vegan Bowl',
      description: 'Fresh seasonal bowl',
      price: 1350,
      is_available: 1,
      inventory_count: 0,
      preparation_time: 10,
      dietary_tags: JSON.stringify(['vegan', 'gluten-free']),
      allergens: '[]',
      nutritional_info: '{}',
    }])

    const veganFast = await searchBusinessPage({
      latitude: 51.9286,
      longitude: 7.3536,
      radiusMeters: 20_000,
      dietary: ['vegan'],
      maxEtaMinutes: 25,
      maxDeliveryFeeCents: 350,
      sort: 'eta',
    })
    expect(veganFast.data.map(b => b.slug)).toEqual(['stever-vegan-fast'])
    expect(veganFast.data[0]?.dietaryTags).toContain('vegan')

    const sortedByFee = await searchBusinessPage({
      latitude: 51.9286,
      longitude: 7.3536,
      radiusMeters: 25_000,
      sort: 'delivery_fee',
    })
    expect(sortedByFee.data[0]?.slug).toBe('stever-vegan-fast')
    expect(sortedByFee.data[1]?.slug).toBe('far-slow-grill')
    expect(sortedByFee.data[0]!.deliveryFeeCents).toBeLessThan(sortedByFee.data[1]!.deliveryFeeCents)
  })

  test('self-serve restaurant claiming supports domain match, global add-and-claim, and owner auto-grant', async () => {
    expect(emailMatchesBusinessDomain('chef@stiftsplatz.de', 'https://www.stiftsplatz.de')).toBe(true)
    expect(emailMatchesBusinessDomain('owner@gmail.com', 'https://gmail.com')).toBe(false)

    const [marketId] = database.seed('markets', [factory.market({ slug: 'nrw-claim-test', currency: 'eur' })])
    const [bizId] = database.seed('businesses', [
      factory.business({
        slug: 'nottuln-alte-post',
        name: 'Alte Post Nottuln',
        city: 'Nottuln',
        website: 'https://alte-post-nottuln.de',
        is_partner: 0,
        is_claimed: 0,
        market_id: marketId,
      }),
    ])
    const [ownerUserId] = database.seed('users', [{
      uuid: crypto.randomUUID(),
      name: 'Anna Becker',
      email: 'anna@alte-post-nottuln.de',
      password: 'hash',
      email_verified_at: '2026-01-01 00:00:00',
    }])
    mailFake()

    const hits = await searchClaimableBusinesses('Alte Post')
    expect(hits.some(h => h.slug === 'nottuln-alte-post' && !h.isClaimed && !h.hasPendingClaim)).toBe(true)

    const submitted = await submitClaim({
      businessSlug: 'nottuln-alte-post',
      claimantName: 'Anna Becker',
      claimantEmail: 'anna@alte-post-nottuln.de',
      role: 'owner',
      phone: '+49 2502 12345',
      intent: 'claim_orders',
      message: 'We would love to turn on direct pickup and delivery.',
    })
    expect(submitted.ok).toBe(true)
    expect(submitted.verificationSent).toBe(true)
    expect(submitted.referenceCode).toMatch(/^CLM-\d{5}$/)

    const queue = await claims('pending')
    const item = queue.find(c => c.id === submitted.claimId)
    // A matching domain is only a hint until the mailbox confirms the claim.
    expect(item?.domainMatch).toBe(true)
    expect(item?.domainVerified).toBe(false)
    expect(item?.intent).toBe('claim_orders')
    expect(item?.role).toBe('owner')
    expect(item?.phone).toBe('+49 2502 12345')

    const decided = await decideClaim(submitted.claimId!, 'approved')
    expect(decided.ok).toBe(true)

    const updatedBiz = await db.selectFrom('businesses')
      .where('id', '=', bizId!)
      .select(['is_claimed', 'team_id', 'phone'])
      .executeTakeFirst() as { is_claimed: number, team_id: number | null, phone: string }
    expect(Number(updatedBiz.is_claimed)).toBe(1)
    expect(Number(updatedBiz.team_id)).toBeGreaterThan(0)
    expect(updatedBiz.phone).toBe('+49 2502 12345')

    const membership = await db.selectFrom('team_members')
      .where('team_id', '=', Number(updatedBiz.team_id))
      .where('user_id', '=', ownerUserId!)
      .select(['role', 'status'])
      .executeTakeFirst() as { role: string, status: string } | undefined
    expect(membership).toEqual({ role: 'owner', status: 'active' })

    // Add & claim an unlisted restaurant in ANY city and country worldwide
    const created = await submitNewBusinessAndClaim({
      businessName: 'Bistro Jordaan',
      businessType: 'restaurant',
      cuisine: 'Dutch, Seasonal',
      address: 'Egelantiersgracht 44',
      city: 'Amsterdam',
      countryCode: 'NL',
      latitude: 52.3755,
      longitude: 4.8814,
      claimantName: 'Bram de Vries',
      claimantEmail: 'bram@bistrojordaan.nl',
      website: 'https://bistrojordaan.nl',
      intent: 'claim_orders',
    })
    expect(created.ok).toBe(true)
    expect(created.verificationSent).toBe(true)
    // The place is listed only once an admin approves the claim.
    expect(created.businessSlug).toBeUndefined()
    const approvedNew = await decideClaim(created.claimId!, 'approved')
    expect(approvedNew.ok).toBe(true)
    const listed = await db.selectFrom('businesses').where('name', '=', 'Bistro Jordaan').select(['slug', 'source']).executeTakeFirst() as { slug: string, source: string } | undefined
    expect(listed?.slug).toContain('amsterdam-bistro-jordaan')
    expect(listed?.source).toBe('partner')
  })

  test('Web and Native Discover + Place screens expose Uber Eats filters, LocationPicker, and Claim UI', async () => {
    const discoverWeb = readFileSync(join(process.cwd(), 'resources/views/discover.stx'), 'utf8')
    expect(discoverWeb).toContain('<LocationPicker')
    const quickFilters = readFileSync(join(process.cwd(), 'resources/components/DiscoverQuickFilters.stx'), 'utf8')
    expect(discoverWeb).toContain('<DiscoverQuickFilters')
    expect(quickFilters).toContain('data-testid="uber-filter-bar"')
    expect(quickFilters).toContain('data-testid="filter-pill-offers"')
    expect(quickFilters).toContain('data-testid="filter-pill-eta"')
    expect(quickFilters).toContain('data-testid="filter-pill-rating"')
    expect(quickFilters).toContain('data-testid="filter-pill-price"')
    expect(quickFilters).toContain('data-testid="filter-pill-fee"')
    expect(quickFilters).toContain('data-testid="filter-pill-dietary"')
    expect(discoverWeb).toContain('data-testid="discover-empty-city"')

    const partnerWeb = readFileSync(join(process.cwd(), 'resources/views/partner.stx'), 'utf8')
    expect(partnerWeb).toContain('data-testid="partner-claim-hub"')
    expect(partnerWeb).toContain('data-testid="partner-claim-search"')
    expect(partnerWeb).toContain('data-testid="add-and-claim-form"')

    const placeBody = readFileSync(join(process.cwd(), 'resources/partials/place-body.stx'), 'utf8')
    const claimCard = readFileSync(join(process.cwd(), 'resources/components/PlaceClaimCard.stx'), 'utf8')
    expect(placeBody).toContain('<PlaceClaimCard')
    expect(claimCard).toContain('data-testid="place-claim-card"')
    expect(claimCard).toContain('data-testid="place-claim-confirmation"')

    const [nativeDiscover, nativePlace] = await Promise.all([
      compileScreenSource(
        readFileSync(join(process.cwd(), 'resources/native/Discover.stx'), 'utf8'),
        join(process.cwd(), 'resources/native/Discover.stx'),
        { root: process.cwd() },
      ),
      compileScreenSource(
        readFileSync(join(process.cwd(), 'resources/native/Place.stx'), 'utf8'),
        join(process.cwd(), 'resources/native/Place.stx'),
        { root: process.cwd() },
      ),
    ])
    const discoverSerialized = JSON.stringify(nativeDiscover.document)
    expect(discoverSerialized).toContain('native-discover-near-me')
    expect(discoverSerialized).toContain('native-discover-offers')
    expect(discoverSerialized).toContain('native-discover-under-30')
    expect(discoverSerialized).toContain('native-discover-top-rated')
    expect(discoverSerialized).toContain('native-discover-vegan')

    const placeSerialized = JSON.stringify(nativePlace.document)
    expect(placeSerialized).toContain('native-place-claim-card')
    expect(placeSerialized).toContain('native-claim-submit')
  }, 20_000)
})
