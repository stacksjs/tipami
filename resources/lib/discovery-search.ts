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
