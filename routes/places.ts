import { response, route } from '@stacksjs/router'
import { orderTimesFor } from '../app/Actions/Order/order-times'
import { getMarketplaceConfig } from '../app/Actions/Config/marketplace'
import { getBusiness, getBusinessLists, getBusinessMenu, getBusinessPromos, getBusinessSurplus, getBusinesses, getCartsHydrate, getCsaPlans, getDiscoverDineOut, getDiscoverSearchHub, getLocationsDetect, getLocationsSearch, getMedia, getRegions, getSearchTypeahead, getSurplus, getTile, postLocationsSelect, postSurplusReserve } from '../app/Actions/Business/endpoints'

/**
 * Places and discovery.
 *
 * Search, place pages, menus, regions and locations, map tiles, rescue bags and the public marketplace settings.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Business/endpoints.ts.
 */

route.get('/businesses', getBusinesses)
route.get('/businesses/{slug}', getBusiness)
route.get('/businesses/{slug}/menu', getBusinessMenu)
route.get('/businesses/{slug}/promos', getBusinessPromos)

/** Live scheduling options, before the buyer provides a delivery address. */
route.get('/businesses/{slug}/order-times', async (request: any) => {
  const times = await orderTimesFor(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return response.json({ data: times }, { headers: { 'Cache-Control': 'no-store' } })
})

route.get('/media/{kind}/{uuid}', getMedia)
route.get('/search/typeahead', getSearchTypeahead)

// ── Public Farm Boxes, Place Curated Lists, and Partner Onboarding Inquiries ──
route.get('/businesses/{slug}/lists', getBusinessLists)
route.get('/csa/plans', getCsaPlans)

// ── Surplus Rescue Bags (Too Good To Go / Retter-Tüten) ──
route.get('/surplus', getSurplus)
route.get('/businesses/{slug}/surplus', getBusinessSurplus)
route.post('/surplus/{id}/reserve', postSurplusReserve).rateLimit(20, 'minute')

// ── Marketplace Configuration & Per-Business Feature Toggles ──
route.get('/config/marketplace', async () => {
  return response.json({ data: await getMarketplaceConfig() })
})

// ── Dine-out Most Booked Discovery ──
route.get('/discover/dine-out', getDiscoverDineOut)

// ── Rich Search Hub (Order Again, Dishes You'll Love, Top Categories) ──
route.get('/discover/search-hub', getDiscoverSearchHub)

// ── Multi-Store Cart Store Hydration ──
route.get('/carts/hydrate', getCartsHydrate)

// ── Self-hosted Vector Tiles (z0-z13 static + cached z14 buildings/POIs) ──
route.get('/tiles/{z}/{x}/{y}', getTile).rateLimit(300, 'minute')
route.get('/regions', getRegions).rateLimit(60, 'minute')

// ── Global City & Country Location Discovery, Detection, and Persistence ──
route.get('/locations/search', getLocationsSearch).rateLimit(60, 'minute')
route.get('/locations/detect', getLocationsDetect).rateLimit(30, 'minute')
route.post('/locations/select', postLocationsSelect).rateLimit(30, 'minute')
