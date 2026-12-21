import { describe, expect, test } from 'bun:test'
import { clearRecentSearches, readRecentSearches, saveRecentSearch } from '../../resources/functions/cart-badge'
import { ensureProfile, publicProfile, updateProfile } from '../../app/Actions/Social/profile'
import { refreshDatabase } from '../support/database'
import { seedKitchens } from '../support/fixtures'

/** A buyer's dietary and cuisine preferences, and their recent searches. */

const database = refreshDatabase()

describe('what a buyer keeps', () => {
  test('personal dietary and favorite cuisine preferences persist on Profile', async () => {
    const world = await seedKitchens(database)
    await ensureProfile(world.userId)
    const updated = await updateProfile(world.userId, {
      dietaryTags: ['vegan', 'halal'],
      allergenExclusions: ['nuts'],
      favoriteCuisines: ['italian', 'ramen', 'bakery', 'unknown_ignored'],
    })
    expect(updated.ok).toBe(true)
    if (!updated.ok)
      return
    expect(updated.profile.dietaryTags).toEqual(['vegan', 'halal'])
    expect(updated.profile.allergenExclusions).toEqual(['nuts'])
    expect(updated.profile.favoriteCuisines).toEqual(['italian', 'ramen', 'bakery'])

    const pub = await publicProfile(updated.profile.handle, world.userId)
    expect(pub?.favoriteCuisines).toEqual(['italian', 'ramen', 'bakery'])
  })

  test('recent search history deduplicates case-insensitively, caps at eight, and clears cleanly', () => {
    const store = new Map<string, string>()
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value) },
        removeItem: (key: string) => { store.delete(key) },
      },
    })
    try {
      clearRecentSearches()
      expect(readRecentSearches()).toEqual([])
      saveRecentSearch('Ramen')
      saveRecentSearch('Tacos')
      saveRecentSearch('Pizza')
      saveRecentSearch('Coffee')
      saveRecentSearch('Bakery')
      saveRecentSearch('ramen')
      saveRecentSearch('Sushi')
      saveRecentSearch('Curry')
      saveRecentSearch('Soup')
      saveRecentSearch('Pasta')
      expect(readRecentSearches()).toEqual(['Pasta', 'Soup', 'Curry', 'Sushi', 'ramen', 'Bakery', 'Coffee', 'Pizza'])
      expect(clearRecentSearches()).toEqual([])
      expect(readRecentSearches()).toEqual([])
    }
    finally {
      if (original)
        Object.defineProperty(globalThis, 'localStorage', original)
      else
        delete (globalThis as any).localStorage
    }
  })
})
