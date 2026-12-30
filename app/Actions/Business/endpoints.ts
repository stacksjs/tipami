import type { RouteRequest } from '../Request/route-request'
import { getMarketplaceConfig } from '../Config/marketplace'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { MediaKind } from '../../Validators/MediaKind'
import { businessBySlug, searchBusinessPage, searchBusinessPins } from './search'
import { businessSearchQueryFrom } from './search-params'
import { ensureProfile } from '../Social/profile'
import { mergedListingSlug } from './listing-redirect'
import { publicListing } from './privacy'
import { menuFor } from '../Order/menu'
import { isOrderTimeAvailable, orderScheduleFor, orderTimesFor } from '../Order/order-times'
import { checkoutPromos } from '../Merchant/promos'
import { catalogLocale, t } from '../Locale/translate'
import { detectVisitorLocation, locationCookieHeader, searchLocations } from './locations'
import { LOCATION_COOKIE, REGIONS, buildCustomRegion, regionBySlug, resolveVisitorRegion } from './regions'
import { tabSecretOf } from '../Dine/endpoints'
import { openCartTable } from '../Dine/tables'
import { errorReply, privateNoStore } from '../Request/replies'
import { hydrateCartStores, mostBookedDineOut } from '../Dine/reservations'
import { publicFarmPlans } from '../Csa/membership'
import { readMediaPhoto } from '../Media/photos'
import { activeSurplusBags, reserveSurplusBag } from './surplus'
import { publicListsFeaturingBusiness } from '../Social/lists'
import { followedProofForBusinesses, searchHubData } from '../Social/discovery'
import { globalTypeahead } from '../Social/typeahead'
import { parseTileCoords, readVectorTile, tileResponse } from '../Tiles/serve'
import { readJsonBody } from '../Request/body'
import { signedInUserId, visitorOf } from '../Request/identity'

/**
 * `GET /api/businesses?lat=&lng=&radius=&bounds=&q=&type=&open_now=&partners_only=&fulfilment=&service=&cuisines=&sort=&limit=&offset=`
 *
 * A page of places, or with `view=pins` every place for a map. `followed=1`
 * and `taste=1` narrow to what the signed-in buyer follows or likes; those
 * answers are the buyer's own and are never cached on the way.
 */
export async function getBusinesses(request: any) {
  const params: Record<string, unknown> = request?.query ?? {}
  const query = businessSearchQueryFrom(params)
  const followed = params.followed === '1'
  const taste = params.taste === '1'

  if (followed || taste) {
    const userId = await signedInUserId(request)
    if (followed)
      query.onlySlugs = userId ? Object.keys(await followedProofForBusinesses(userId)) : []
    if (taste) {
      const profile = userId ? await ensureProfile(userId) : null
      query.tasteTerms = profile ? [...profile.favoriteCuisines, ...profile.dietaryTags] : []
      if (query.tasteTerms.length === 0)
        query.onlySlugs = []
    }
  }

  const body = params.view === 'pins'
    ? await searchBusinessPins(query)
    : await searchBusinessPage(query).then(page => ({ ...page, count: page.data.length }))

  return Response.json(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': followed || taste ? 'private, no-store' : 'public, max-age=0, s-maxage=30, stale-while-revalidate=60',
      'Vary': 'Accept-Language',
    },
  })
}

/** `GET /api/businesses/{slug}` - one business with hours, menu and reviews. */
export async function getBusiness(request: any) {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const found = await businessBySlug(slug, new Date(), catalogLocale(request))

  if (!found) {
    const destination = await mergedListingSlug(slug)
    if (destination) {
      const qs = new URLSearchParams(
        Object.entries(request?.query ?? {})
          .filter(([, value]) => value !== undefined && value !== null)
          .map(([key, value]) => [key, String(value)]),
      ).toString()
      const search = qs ? `?${qs}` : ''
      return new Response(null, {
        status: 308,
        headers: { Location: `/api/businesses/${encodeURIComponent(destination)}${search}`, 'Cache-Control': 'no-store' },
      })
    }
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  }

  return Response.json({ data: { ...found, business: publicListing(found.business) } }, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=60',
      'Vary': 'Accept-Language',
    },
  })
}

/**
 * The menu for one business, with modifier groups.
 *
 * `GET /api/businesses/{slug}/menu`
 *
 * Separate from the business endpoint because the ordering screen needs the
 * groups and options, and the browse screens never do. Sending them everywhere
 * would triple a payload most callers throw away.
 */
export async function getBusinessMenu(request: any) {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const value = request.get('scheduledFor') ?? null
  const now = new Date()
  const headers = { 'Cache-Control': 'no-store' }
  if (value !== null) {
    const schedule = await orderScheduleFor(slug)
    if (!schedule || !isOrderTimeAvailable(schedule, value, now))
      return Response.json({ code: 'order_time_unavailable', message: t('checkout.order_time_unavailable') }, { status: 422, headers })
  }

  const menu = await menuFor(slug, value === null ? now : new Date(value), catalogLocale(request))

  if (!menu)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))

  return Response.json({ data: menu }, { headers })
}

/** The promo codes a restaurant lists at checkout, that work today. */
export async function getBusinessPromos(request: any) {
  const data = await checkoutPromos(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'no-store' } })
    : response.json({ message: t('promos.missing_business') }, 404)
}

export async function getMedia(request: any) {
  const kindCheck = await validateActionPayload(
    { kind: String(request?.getParam?.('kind') ?? '') },
    { kind: 'media-kind' },
  )
  const uuid = String(request?.getParam?.('uuid') ?? '')
  if (!kindCheck.valid)
    return errorReply(404, 'not_found', t('replies.not_found'))
  const photo = await readMediaPhoto(kindCheck.validated.kind as MediaKind, uuid)
  if (!photo.ok)
    return errorReply(404, 'not_found', t('replies.not_found'))
  return new Response(Buffer.from(photo.bytes), {
    status: 200,
    headers: {
      'Content-Type': photo.mime,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

/** `GET /api/search/typeahead?q=&market=&region=`: instant header search across places, dishes, lists, and tasters. */
export async function getSearchTypeahead(request: any) {
  const q = request?.query?.q ? String(request.query.q) : ''
  const explicitMarket = request?.query?.market ? String(request.query.market) : ''
  const regionParam = request?.query?.region ? String(request.query.region) : ''
  const market = explicitMarket || (regionParam ? regionBySlug(regionParam)?.market : undefined)
  return Response.json(
    { data: await globalTypeahead(q, { market }) },
    { headers: { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=60' } },
  )
}

export async function getBusinessLists(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  return response.json({
    data: await publicListsFeaturingBusiness(slug, Number(request?.query?.limit ?? 6)),
  })
}

export async function getCsaPlans(request: any) {
  return response.json({
    data: await publicFarmPlans({
      market: request?.query?.market ? String(request.query.market) : undefined,
      limit: Number(request?.query?.limit ?? 12),
    }),
  })
}

export async function getSurplus(request: any) {
  return response.json({
    data: await activeSurplusBags({
      market: request?.query?.market ? String(request.query.market) : undefined,
      limit: Number(request?.query?.limit ?? 12),
    }),
  })
}

export async function getBusinessSurplus(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  return response.json({
    data: await activeSurplusBags({
      businessSlug: slug,
      limit: Number(request?.query?.limit ?? 10),
      includeSoldOut: request?.query?.all === '1',
    }),
  })
}

export async function postSurplusReserve(request: any) {
  const bagId = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await reserveSurplusBag(bagId, buyer, Number(body.quantity ?? 1), body.attemptKey)
  if (!res.ok)
    return response.json({ message: res.reason, code: res.code, quantityRemaining: res.quantityRemaining }, res.status)
  const { replayed, ...data } = res
  return Response.json({ data }, { status: replayed ? 200 : 201, headers: { 'Cache-Control': 'private, no-store' } })
}

function resolveRequestRegion(request: any, query: Record<string, string | undefined>) {
  const cookieHeader = request?.headers?.get?.('cookie') ?? ''
  const cookieMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)${LOCATION_COOKIE}=([^;]+)`))
  return resolveVisitorRegion({
    query: {
      region: query.region ?? undefined,
      lat: query.lat ?? undefined,
      lng: query.lng ?? undefined,
      city: query.city ?? undefined,
      country: query.country ?? undefined,
      radius: query.radius ?? undefined,
    },
    cookie: cookieMatch?.[1] ?? null,
    headers: request?.headers,
  })
}

export async function getDiscoverDineOut(request: any) {
  const query: Record<string, string | undefined> = request?.query ?? {}
  const region = resolveRequestRegion(request, query)
  const cuisine = query.cuisine ?? undefined
  const sortParam = query.sort
  const sort = sortParam === 'rating' || sortParam === 'distance' ? sortParam : 'booked'
  const limit = query.limit ? Number(query.limit) : 12
  const places = await mostBookedDineOut({ region, cuisine, sort, limit })
  return Response.json({ data: places, region: region.slug }, { headers: { 'Cache-Control': 'public, max-age=30' } })
}

export async function getDiscoverSearchHub(request: any) {
  const query: Record<string, string | undefined> = request?.query ?? {}
  const region = resolveRequestRegion(request, query)
  const data = await searchHubData({
    region,
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getCartsHydrate(request: any) {
  const query: Record<string, string | undefined> = request?.query ?? {}
  const raw = String(query.slugs ?? '')
  const slugs = raw.split(',').map(s => s.trim()).filter(Boolean)
  const data = await hydrateCartStores(slugs)
  const tabs = new Set((query.tabs ?? '').split(',', 25).map(Number))
  for (const id of tabs) {
    if (!Number.isSafeInteger(id) || id <= 0)
      continue
    const secret = tabSecretOf(request, id)
    if (!secret)
      continue
    const table = await openCartTable(id, secret)
    if (table && Object.hasOwn(data, table.slug))
      return Response.json({ data, table }, { headers: privateNoStore })
  }
  return Response.json({ data, table: null }, { headers: privateNoStore })
}

export async function getTile(request: any) {
  const coords = parseTileCoords(request?.getParam?.('z'), request?.getParam?.('x'), request?.getParam?.('y'))
  if (!coords)
    return new Response(null, { status: 400 })
  const tile = await readVectorTile(coords)
  return tileResponse(tile, request?.headers)
}

/**
 * `GET /api/regions` - the featured regions the apps offer as chips, with
 * what a phone needs to browse one. The apps keep the last answer for when
 * they are offline (resources/functions/native-regions.ts), so a new
 * region reaches them without a release.
 */
export function getRegions() {
  return Response.json({
    data: {
      regions: REGIONS.map(region => ({
        slug: region.slug,
        name: region.name,
        market: region.market,
        currency: region.currency,
        locale: region.locale,
        countryCode: region.countryCode,
        latitude: region.latitude,
        longitude: region.longitude,
        radiusMeters: region.radiusMeters,
      })),
    },
  }, { headers: { 'Cache-Control': 'public, max-age=3600' } })
}

export async function getLocationsSearch(request: any) {
  const query: Record<string, string | undefined> = request?.query ?? {}
  const q = query.q ?? ''
  const limit = query.limit ? Number(query.limit) : 10
  const allowRemote = query.offline !== '1'
  const items = await searchLocations(q, { limit, allowRemote })
  return Response.json({ data: items }, { headers: { 'Cache-Control': 'public, max-age=60' } })
}

export async function getLocationsDetect(request: any) {
  const query: Record<string, string | undefined> = request?.query ?? {}
  const latRaw = query.lat ?? null
  const lngRaw = query.lng ?? null
  const lat = latRaw !== null && latRaw !== '' ? Number(latRaw) : undefined
  const lng = lngRaw !== null && lngRaw !== '' ? Number(lngRaw) : undefined
  const notNullIsland = !(lat === 0 && lng === 0)
  const validLat = notNullIsland && lat !== undefined && Number.isFinite(lat) && lat >= -90 && lat <= 90 ? lat : undefined
  const validLng = notNullIsland && lng !== undefined && Number.isFinite(lng) && lng >= -180 && lng <= 180 ? lng : undefined
  const cookieHeader = request?.headers?.get?.('cookie') ?? ''
  const cookieMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)${LOCATION_COOKIE}=([^;]+)`))
  const detected = await detectVisitorLocation({
    latitude: validLat,
    longitude: validLng,
    cookie: cookieMatch?.[1] ?? null,
    headers: request?.headers,
    allowRemote: query.offline !== '1',
  })
  return Response.json(
    { data: detected.region, source: detected.source },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
}

export async function postLocationsSelect(request: any) {
  const body = await readJsonBody(request)
  const hasLatInput = typeof body.latitude === 'number' || (typeof body.latitude === 'string' && body.latitude.trim() !== '')
  const hasLngInput = typeof body.longitude === 'number' || (typeof body.longitude === 'string' && body.longitude.trim() !== '')
  const lat = hasLatInput ? Number(body.latitude) : Number.NaN
  const lng = hasLngInput ? Number(body.longitude) : Number.NaN
  const hasValidCoords = Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
    && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
  const requestedCountry = typeof body.countryCode === 'string' && body.countryCode.trim()
    ? body.countryCode.trim().toUpperCase()
    : undefined
  const slugMatch = body.slug ? regionBySlug(String(body.slug)) : undefined
  // Avoid colliding same-name global cities (e.g. Venice, IT vs Venice, CA) when countryCode/coords disagree.
  let chosen = slugMatch && (!requestedCountry || slugMatch.countryCode.toUpperCase() === requestedCountry) && (!hasValidCoords || (Math.abs(slugMatch.latitude - lat) < 1 && Math.abs(slugMatch.longitude - lng) < 1))
    ? slugMatch
    : undefined
  if (!chosen) {
    if (!hasValidCoords) {
      chosen = resolveVisitorRegion({
        query: { region: typeof body.slug === 'string' ? body.slug : undefined },
        headers: request?.headers,
      })
    }
    else {
      chosen = buildCustomRegion({
        slug: typeof body.slug === 'string' ? body.slug : undefined,
        name: String(body.name ?? 'Nearby'),
        countryCode: requestedCountry,
        countryName: typeof body.countryName === 'string' ? body.countryName : undefined,
        latitude: lat,
        longitude: lng,
        radiusMeters: Math.min(200_000, Math.max(1_000, Number(body.radiusMeters) || 20_000)),
        currency: typeof body.currency === 'string' ? body.currency : undefined,
      })
    }
  }
  return Response.json(
    { data: chosen },
    {
      headers: {
        'Cache-Control': 'private, no-store',
        'Set-Cookie': locationCookieHeader(chosen),
      },
    },
  )
}

export async function getBusinessOrderTimes(request: RouteRequest<'/businesses/{slug}/order-times'>) {
  const times = await orderTimesFor(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return response.json({ data: times }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function getMarketplaceSettings() {
  return response.json({ data: await getMarketplaceConfig() })
}
