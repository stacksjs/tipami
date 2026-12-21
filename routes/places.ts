import { route } from '@stacksjs/router'
import { getBusiness, getBusinesses, getBusinessLists, getBusinessMenu, getBusinessOrderTimes, getBusinessPromos, getBusinessSurplus, getCartsHydrate, getCsaPlans, getDiscoverDineOut, getDiscoverSearchHub, getLocationsDetect, getLocationsSearch, getMarketplaceSettings, getMedia, getRegions, getSearchTypeahead, getSurplus, getTile, postLocationsSelect, postSurplusReserve } from '../app/Actions/Business/endpoints'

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
route.get('/businesses/{slug}/order-times', getBusinessOrderTimes)

route.get('/media/{kind}/{uuid}', getMedia)
route.get('/search/typeahead', getSearchTypeahead)
route.get('/businesses/{slug}/lists', getBusinessLists)
route.get('/csa/plans', getCsaPlans)
route.get('/surplus', getSurplus)
route.get('/businesses/{slug}/surplus', getBusinessSurplus)
route.post('/surplus/{id}/reserve', postSurplusReserve).rateLimit(20, 'minute')

route.get('/config/marketplace', getMarketplaceSettings)

route.get('/discover/dine-out', getDiscoverDineOut)
route.get('/discover/search-hub', getDiscoverSearchHub)
route.get('/carts/hydrate', getCartsHydrate)
route.get('/tiles/{z}/{x}/{y}', getTile).rateLimit(300, 'minute')
route.get('/regions', getRegions).rateLimit(60, 'minute')
route.get('/locations/search', getLocationsSearch).rateLimit(60, 'minute')
route.get('/locations/detect', getLocationsDetect).rateLimit(30, 'minute')
route.post('/locations/select', postLocationsSelect).rateLimit(30, 'minute')
