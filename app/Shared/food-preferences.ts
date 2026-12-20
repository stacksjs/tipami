// Stable profile values shared by the marketplace, web and installed apps.
export const foodPreferences = {
  dietaryTags: [
    { value: 'vegetarian', label: 'Vegetarian' },
    { value: 'vegan', label: 'Vegan' },
    { value: 'gluten_free', label: 'Gluten-free' },
    { value: 'halal', label: 'Halal' },
    { value: 'kosher', label: 'Kosher' },
    { value: 'dairy_free', label: 'Dairy-free' },
    { value: 'nut_free', label: 'Nut-free' },
    { value: 'spicy', label: 'Loves spice' },
  ],
  allergens: [
    { value: 'nuts', label: 'Nuts' },
    { value: 'dairy', label: 'Dairy' },
    { value: 'gluten', label: 'Gluten' },
    { value: 'shellfish', label: 'Shellfish' },
    { value: 'soy', label: 'Soy' },
    { value: 'eggs', label: 'Eggs' },
    { value: 'sesame', label: 'Sesame' },
  ],
  favoriteCuisines: [
    { value: 'italian', label: 'Italian & Pasta' },
    { value: 'ramen', label: 'Ramen & Japanese' },
    { value: 'tacos', label: 'Tacos & Mexican' },
    { value: 'bakery', label: 'Bakery & Sourdough' },
    { value: 'coffee', label: 'Coffee & Cafe' },
    { value: 'mediterranean', label: 'Mediterranean' },
    { value: 'farm_fresh', label: 'Farm Fresh' },
    { value: 'regional', label: 'Regional & Local' },
    { value: 'burgers', label: 'Burgers & Grill' },
    { value: 'asian', label: 'Asian' },
    { value: 'spicy', label: 'Spicy & Bold' },
    { value: 'desserts', label: 'Pastry & Desserts' },
  ],
}

export function foodPreferenceMessages(translate: (key: string) => string) {
  const messages: Record<string, string> = {}
  for (const [group, options] of Object.entries(foodPreferences)) {
    for (const option of options) {
      const key = `food_choices.${group}.${option.value}`
      messages[key] = translate(key)
    }
  }
  return messages
}
