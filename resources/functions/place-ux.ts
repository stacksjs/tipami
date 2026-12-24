export interface ViewerDietaryProfile {
  dietaryTags: string[]
  allergenExclusions: string[]
}

/** Profile values, not words: `dietLabelKey` and `allergenLabelKey` name them. */
export interface DishDietaryBadges {
  matches: string[]
  warnings: string[]
}

const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  eggs: ['egg', 'eggs'],
  nuts: ['nuts', 'nut', 'peanuts', 'peanut', 'tree_nuts', 'almonds', 'walnuts'],
  dairy: ['dairy', 'milk', 'cheese', 'lactose'],
  gluten: ['gluten', 'wheat'],
  shellfish: ['shellfish', 'crustaceans', 'shrimp', 'crab', 'lobster'],
  soy: ['soy', 'soya', 'soybean'],
  sesame: ['sesame'],
}

/** The locale key that names a badge, for the page or the app to say in the reader's language. */
export function dietLabelKey(tag: string): string {
  // On a profile "spicy" is a taste; on a dish it is a fact about the dish.
  return tag === 'spicy' ? 'food_choices.spicy_dish' : `food_choices.dietaryTags.${tag}`
}

export function allergenLabelKey(allergen: string): string {
  return `food_choices.allergens.${allergen}`
}

function normalizeToken(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_')
}

export function matchDishDietary(
  item: { dietaryTags?: string[], allergens?: string[] } | null | undefined,
  profile: ViewerDietaryProfile,
): DishDietaryBadges {
  if (!item || (!profile.dietaryTags.length && !profile.allergenExclusions.length))
    return { matches: [], warnings: [] }

  const itemTags = new Set((item.dietaryTags ?? []).map(normalizeToken))
  const itemAllergens = new Set((item.allergens ?? []).map(normalizeToken))

  const matches: string[] = []
  for (const tag of profile.dietaryTags) {
    const key = normalizeToken(tag)
    if (itemTags.has(key))
      matches.push(key)
  }

  const warnings: string[] = []
  for (const excluded of profile.allergenExclusions) {
    const key = normalizeToken(excluded)
    const variants = ALLERGEN_SYNONYMS[key] || [key]
    if (variants.some(v => itemAllergens.has(v)))
      warnings.push(key)
  }

  return { matches, warnings }
}

/** Whether a dish lists nothing the reader said they avoid, by any of the names menus use for it. */
export function dishAvoidsAllergens(item: { allergens?: string[] } | null | undefined, exclusions: string[]): boolean {
  return matchDishDietary(item, { dietaryTags: [], allergenExclusions: exclusions }).warnings.length === 0
}

/** Diets that hold whenever another does: a vegan dish is also vegetarian. */
const DIETS_IMPLIED_BY: Record<string, string[]> = {
  vegetarian: ['vegan'],
  dairy_free: ['vegan'],
}

/** "Vegan." in a description counts; "not vegan", "nicht vegan" and "niet vegan" do not. */
const NEGATED_DIET = /(?:^|_)(?:not|non|no|isn't|never|nicht|kein|keine|niet|geen)_(?:strictly_|fully_|ganz_|100%_)?$/

function textNamesDiet(text: string, diet: string): boolean {
  const words = normalizeToken(text)
  for (let at = words.indexOf(diet); at >= 0; at = words.indexOf(diet, at + diet.length)) {
    const before = words.slice(0, at)
    const startsWord = !/[\p{L}\p{N}]$/u.test(before)
    if (startsWord && !NEGATED_DIET.test(before))
      return true
  }
  return false
}

/** Whether a dish suits one diet, by its tags or by what its own text says. */
export function dishSuitsDiet(item: { dietaryTags?: string[] } | null | undefined, diet: string, text = ''): boolean {
  const wanted = normalizeToken(diet)
  if (!wanted)
    return true
  const accepted = [wanted, ...(DIETS_IMPLIED_BY[wanted] ?? [])]
  const tags = new Set((item?.dietaryTags ?? []).map(normalizeToken))
  return accepted.some(name => tags.has(name) || textNamesDiet(text, name))
}

/** Tags in the same list that say what somebody enjoys rather than what they can eat. */
const TASTES = new Set(['spicy'])

/** Whether a dish suits every diet the reader follows. A taste only counts when it is all they picked. */
export function dishSuitsDiets(item: { dietaryTags?: string[] } | null | undefined, diets: string[], text = ''): boolean {
  const required = diets.filter(diet => !TASTES.has(normalizeToken(diet)))
  return (required.length ? required : diets).every(diet => dishSuitsDiet(item, diet, text))
}

export function observeMenuSections(onActive: (sectionId: string) => void): () => void {
  const doc = globalThis.document
  if (!doc || typeof IntersectionObserver !== 'function')
    return () => {}

  const nodes = Array.from(doc.querySelectorAll('[id^="menu-section-"]'))
  if (!nodes.length)
    return () => {}

  const visible = new Map<string, number>()
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting)
          visible.set(entry.target.id, entry.boundingClientRect.top)
        else
          visible.delete(entry.target.id)
      }
      if (visible.size > 0) {
        const best = [...visible.entries()].sort((a, b) => Math.abs(a[1]) - Math.abs(b[1]))[0]
        if (best)
          onActive(best[0])
      }
    },
    { rootMargin: '-96px 0px -55% 0px', threshold: [0, 0.25] },
  )

  for (const node of nodes)
    observer.observe(node)

  return () => observer.disconnect()
}

export function bindLightboxKeyboard(handlers: {
  isOpen: () => boolean
  close: () => void
  prev: () => void
  next: () => void
}): () => void {
  const onKeydown = (event: KeyboardEvent) => {
    if (!handlers.isOpen())
      return
    if (event.key === 'Escape') {
      event.preventDefault()
      handlers.close()
    }
    else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      handlers.prev()
    }
    else if (event.key === 'ArrowRight') {
      event.preventDefault()
      handlers.next()
    }
  }
  globalThis.addEventListener?.('keydown', onKeydown)
  return () => globalThis.removeEventListener?.('keydown', onKeydown)
}
