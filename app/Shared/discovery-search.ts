import type { BusinessResult } from '../Actions/Business/search'

const synonymGroups = [
  ['coffee', 'kaffee', 'cafe', 'espresso'],
  ['bakery', 'backerei', 'baeckerei', 'brot', 'pastry'],
  ['doner', 'doener', 'kebab', 'kebap'],
]
const synonyms = new Map(synonymGroups.flatMap(group => group.map(term => [term, group] as const)))

export function searchVariants(word: string): string[] {
  return synonyms.get(word) ?? [word]
}

export function foldSearchText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

export function discoverySearchWords(value: string): string[] {
  return foldSearchText(value).trim().split(/\s+/).filter(Boolean)
}

export function matchesDiscoveryWords(words: string[], foldedText: string): boolean {
  return words.every(word => searchVariants(word).some(term => foldedText.includes(term)))
}

/**
 * Whether a place suits a buyer's taste: any of their favourite cuisines or
 * dietary tags (`farm_fresh`, `vegan`) appears in the place's folded text.
 * The endpoint filters on it and the card badge shows it, from this one rule.
 */
export function matchesTaste(terms: readonly string[], foldedText: string): boolean {
  const normalize = (value: string) => foldSearchText(value).replace(/[-_\s]+/g, ' ').trim()
  const text = normalize(foldedText)
  return terms.some((term) => {
    const key = normalize(String(term))
    return key.length > 0 && text.includes(key)
  })
}

/** Web and native cards present the same quoted range, including for pickup without coordinates. */
export function discoveryEta(business: BusinessResult): { from: number, to: number } | null {
  if (!business?.isPartner || business.ordersPaused || business.estimateMode === 'dinein')
    return null
  const pickup = business.estimateMode === 'pickup'
  if (pickup ? !business.offersPickup : !business.offersDelivery || business.distanceMeters == null)
    return null
  const { estimatedEtaMinutes: from, estimatedEtaUpperMinutes: to } = business
  return Number.isFinite(from) && Number.isFinite(to) ? { from, to } : null
}

export function laterDishes(business: BusinessResult): string {
  return (business.matchingDishes ?? []).filter(dish => dish.availableAtMenuTime === false).map(dish => dish.name).join(', ')
}
