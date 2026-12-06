import { apiGet, send } from './session'

export interface ClientLocationOption {
  slug: string
  name: string
  countryCode: string
  countryName: string
  latitude: number
  longitude: number
  radiusMeters: number
  currency: string
  listingCount: number
  featured: boolean
  source: 'hub' | 'directory' | 'preset' | 'geocoder'
  subtitle: string
}

export async function fetchLocations(query: string, limit = 10): Promise<ClientLocationOption[]> {
  try {
    const params = new URLSearchParams({ limit: String(limit) })
    if (query.trim())
      params.set('q', query.trim())
    const res = await apiGet(`/api/locations/search?${params.toString()}`, 'no-store')
    if (!res.ok)
      return []
    const body = await res.json()
    return Array.isArray(body?.data) ? body.data : []
  }
  catch {
    return []
  }
}

export async function selectVisitorLocation(option: Pick<ClientLocationOption, 'slug' | 'name' | 'countryCode' | 'countryName' | 'latitude' | 'longitude' | 'radiusMeters' | 'currency'>): Promise<void> {
  try {
    await send('/api/locations/select', {
      slug: option.slug,
      name: option.name,
      countryCode: option.countryCode,
      countryName: option.countryName,
      latitude: option.latitude,
      longitude: option.longitude,
      radiusMeters: option.radiusMeters,
      currency: option.currency,
    })
  }
  catch {}
}

export function locationHrefFor(basePath: string, option: Pick<ClientLocationOption, 'slug' | 'name' | 'countryCode' | 'latitude' | 'longitude' | 'featured'>): string {
  const params = new URLSearchParams()
  if (option.featured) {
    params.set('region', option.slug)
  }
  else {
    params.set('lat', String(option.latitude))
    params.set('lng', String(option.longitude))
    params.set('city', option.name)
    params.set('country', option.countryCode)
  }
  return `${basePath}?${params.toString()}`
}

export async function detectBrowserLocation(): Promise<ClientLocationOption | null> {
  const nav = (globalThis as typeof globalThis & { navigator?: Navigator }).navigator
  if (!nav?.geolocation)
    return null

  const coords = await new Promise<{ latitude: number, longitude: number } | null>((resolve) => {
    nav.geolocation.getCurrentPosition(
      pos => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 6000, maximumAge: 300_000 },
    )
  })

  if (!coords)
    return null

  try {
    const res = await apiGet(`/api/locations/detect?lat=${coords.latitude}&lng=${coords.longitude}`, 'no-store')
    if (!res.ok)
      return null
    const body = await res.json()
    const region = body?.data
    if (!region?.name)
      return null
    return {
      slug: String(region.slug || ''),
      name: String(region.name),
      countryCode: String(region.countryCode || 'US'),
      countryName: String(region.countryName || ''),
      latitude: Number(region.latitude ?? coords.latitude),
      longitude: Number(region.longitude ?? coords.longitude),
      radiusMeters: Number(region.radiusMeters ?? 20_000),
      currency: String(region.currency || 'usd'),
      listingCount: 0,
      featured: !region.isCustom,
      source: 'geocoder',
      subtitle: String(region.countryName || ''),
    }
  }
  catch {
    return null
  }
}
