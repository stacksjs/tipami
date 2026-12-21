const synonyms: Record<string, string[]> = {
  coffee: ['coffee', 'kaffee', 'cafe', 'espresso'],
  kaffee: ['kaffee', 'coffee', 'cafe', 'espresso'],
  bakery: ['bakery', 'backerei', 'baeckerei', 'brot', 'pastry'],
  backerei: ['backerei', 'baeckerei', 'bakery', 'brot'],
  baeckerei: ['baeckerei', 'backerei', 'bakery', 'brot'],
  doner: ['doner', 'doener', 'kebab', 'kebap'],
  kebab: ['kebab', 'kebap', 'doner', 'doener'],
}

export function foldSearchText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

export function discoverySearchWords(value: string): string[] {
  return foldSearchText(value).trim().split(/\s+/).filter(Boolean)
}

export function matchesDiscoveryWords(words: string[], foldedText: string): boolean {
  return words.every((word) => {
    const variants = Object.hasOwn(synonyms, word) ? synonyms[word] : undefined
    return variants ? variants.some(term => foldedText.includes(term)) : foldedText.includes(word)
  })
}

/**
 * Whether a place suits a buyer's taste: any of their favourite cuisines or
 * dietary tags (`farm_fresh`, `vegan`) appears in the place's folded text.
 * The endpoint filters on it and the card badge shows it, from this one rule.
 */
export function matchesTaste(terms: readonly string[], foldedText: string): boolean {
  return terms.some(term => foldedText.includes(foldSearchText(String(term).replace(/_/g, ' '))))
}
