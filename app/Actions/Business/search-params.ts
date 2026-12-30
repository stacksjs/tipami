import { parseCoordinates } from '@stacksjs/commerce/geo'
import type { BusinessSearchQuery } from './search'
import { DISCOVERY_SERVICES, DISCOVERY_SORTS, parseDiscoveryBounds } from '../../Shared/discovery-filters'
import type { DiscoveryService, DiscoverySort } from '../../Shared/discovery-filters'

/**
 * The discovery endpoint's query string as a search, for `GET /api/businesses`
 * and for the Discover view, which renders its first page from the same
 * parameters the browser would send (see app/Shared/discovery-filters.ts).
 *
 * The filters that depend on who is asking (`followed`, `taste`) are not read
 * here: they need the signed-in user, which the endpoint resolves.
 */
export function businessSearchQueryFrom(params: Record<string, unknown>): BusinessSearchQuery {
  const number = (value: unknown): number | undefined => {
    if (value === undefined || value === null || String(value).trim() === '')
      return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const flag = (value: unknown): boolean => value === '1' || value === 'true'
  const csv = (value: unknown): string[] | undefined => {
    const raw = String(value ?? '').trim()
    if (!raw)
      return undefined
    return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  }
  const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | undefined =>
    (allowed as readonly string[]).includes(String(value)) ? value as T : undefined

  const centre = parseCoordinates(params.lat, params.lng)
  return {
    latitude: centre?.latitude,
    longitude: centre?.longitude,
    radiusMeters: number(params.radius),
    bounds: parseDiscoveryBounds(params.bounds),
    q: params.q ? String(params.q) : undefined,
    type: params.type ? String(params.type) : undefined,
    openNow: params.open_now === 'confirmed' ? 'confirmed' : flag(params.open_now),
    partnersOnly: flag(params.partners_only),
    fulfilment: oneOf<DiscoveryService>(DISCOVERY_SERVICES, params.fulfilment),
    service: oneOf<DiscoveryService>(DISCOVERY_SERVICES, params.service),
    dietary: csv(params.dietary),
    excludeAllergens: csv(params.exclude_allergens),
    cuisines: csv(params.cuisines),
    maxPriceTier: number(params.max_price_tier),
    minRating: number(params.min_rating),
    maxEtaMinutes: number(params.max_eta),
    maxDeliveryFeeCents: number(params.max_delivery_fee),
    hasPromo: flag(params.has_promo) || undefined,
    offersOnly: flag(params.offers_only) || undefined,
    localsOnly: flag(params.locals_only) || undefined,
    rescueOnly: flag(params.rescue_only) || flag(params.rescue) || undefined,
    sort: oneOf<DiscoverySort>(DISCOVERY_SORTS, params.sort),
    limit: number(params.limit),
    offset: number(params.offset),
  }
}
