import { placesInBox } from '../../Queries/Social/region'
import type { Region } from '../Business/regions'
import { boundingBox, distanceInMeters } from '../Business/geo'

export async function regionalBusinessIds(region: Region): Promise<string> {
  const box = boundingBox(region, region.radiusMeters)
  const places = await placesInBox(region.market, box)

  return JSON.stringify(places.filter(place => distanceInMeters(region, place) <= region.radiusMeters).map(place => place.id))
}
