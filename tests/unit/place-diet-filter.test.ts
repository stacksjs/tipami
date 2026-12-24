import { describe, expect, test } from 'bun:test'
import { dishAvoidsAllergens, dishSuitsDiet, dishSuitsDiets } from '../../resources/functions/place-ux'
import { translateFor } from '../../app/Actions/Locale/translate'
import { foodPreferences } from '../../app/Shared/food-preferences'
import { allergenLabelKey, dietLabelKey } from '../../resources/functions/place-ux'
import { dishDietLine, filterMenuSections } from '../../resources/lib/native-place-menu'

/** What the menu hides for somebody with an allergy, and what it offers somebody on a diet. */

describe('hiding my allergens', () => {
  test('finds an allergen under whichever name the menu used', () => {
    expect(dishAvoidsAllergens({ allergens: ['egg'] }, ['eggs'])).toBe(false)
    expect(dishAvoidsAllergens({ allergens: ['Tree nuts'] }, ['nuts'])).toBe(false)
    expect(dishAvoidsAllergens({ allergens: ['milk'] }, ['dairy'])).toBe(false)
    expect(dishAvoidsAllergens({ allergens: ['wheat'] }, ['gluten'])).toBe(false)
    expect(dishAvoidsAllergens({ allergens: ['crustaceans'] }, ['shellfish'])).toBe(false)
  })

  test('keeps a dish that lists none of them', () => {
    expect(dishAvoidsAllergens({ allergens: ['egg'] }, ['nuts'])).toBe(true)
    expect(dishAvoidsAllergens({ allergens: [] }, ['eggs'])).toBe(true)
    expect(dishAvoidsAllergens({ allergens: ['egg'] }, [])).toBe(true)
  })
})

describe('what a dish badge says', () => {
  const inGerman = { t: (key: string, values?: Record<string, unknown>) => translateFor(key, 'de', values as never) } as never
  const dish = (more: object) => ({ id: 1, name: 'Dish', ...more }) as never

  test('names the allergen and the diet in the reader\'s language', () => {
    expect(dishDietLine(inGerman, dish({ allergens: ['egg'] }), { dietaryTags: [], allergenExclusions: ['eggs'] })).toContain('Eier')
    expect(dishDietLine(inGerman, dish({ dietaryTags: ['spicy'] }), { dietaryTags: ['spicy'], allergenExclusions: [] })).toContain('Scharf')
  })

  test('has a word for every choice a profile offers', () => {
    const keys = [...foodPreferences.dietaryTags.map(({ value }) => dietLabelKey(value)), ...foodPreferences.allergens.map(({ value }) => allergenLabelKey(value))]
    for (const locale of ['en', 'de', 'nl']) {
      for (const key of keys)
        expect(translateFor(key, locale)).not.toBe(key)
    }
  })
})

describe('eating to a diet', () => {
  test('reads the tag, or a description that says so', () => {
    expect(dishSuitsDiet({ dietaryTags: ['gluten-free'] }, 'gluten_free')).toBe(true)
    expect(dishSuitsDiet({ dietaryTags: [] }, 'vegan', 'Pasta e Ceci Kichererbsen, Rosmarin. Vegan.')).toBe(true)
    expect(dishSuitsDiet({ dietaryTags: ['vegan'] }, 'vegetarian')).toBe(true)
  })

  test('is not fooled by a description that says the opposite', () => {
    for (const text of ['Contains honey, not vegan', 'Nicht vegan', 'Niet vegan', 'Non-vegan option', 'Not strictly vegan'])
      expect(dishSuitsDiet({ dietaryTags: [] }, 'vegan', text)).toBe(false)
    expect(dishSuitsDiet({ dietaryTags: ['vegetarian'] }, 'vegan')).toBe(false)
  })

  test('has to suit every diet somebody follows, while a taste alone rules nothing out', () => {
    const veganOnly = { dietaryTags: ['vegan'] }
    expect(dishSuitsDiets(veganOnly, ['vegan', 'halal'])).toBe(false)
    expect(dishSuitsDiets({ dietaryTags: ['vegan', 'halal'] }, ['vegan', 'halal'])).toBe(true)
    expect(dishSuitsDiets(veganOnly, ['vegan', 'spicy'])).toBe(true)
    expect(dishSuitsDiets(veganOnly, ['spicy'])).toBe(false)
  })

  test('the native menu applies the same rules', () => {
    const sections = [{ name: 'Mains', items: [
      { id: 1, name: 'Tofu', description: 'Vegan.' },
      { id: 2, name: 'Honey toast', description: 'Not vegan', allergens: ['egg'] },
    ] }] as never
    const viewer = { dietaryTags: [], allergenExclusions: ['eggs'] }
    const ids = (diet: 'vegan' | 'safe') => filterMenuSections(sections, '', diet, viewer).flatMap(entry => entry.items.map(item => item.id))
    expect(ids('vegan')).toEqual([1])
    expect(ids('safe')).toEqual([1])
  })
})
