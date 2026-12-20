import type { I18n } from '@stacksjs/i18n/client'
import type { Menu, MenuItem } from '../../app/Actions/Order/menu'
import type { NativeBasketLine } from './native-checkout'
import { buildConfiguredLine, configuredLineCents } from '@stacksjs/commerce/modifiers'
import { MAX_LINE_QUANTITY } from '../../app/Actions/Order/order-limits'
import { evaluateLineOffer, selectOffersForYou } from '../../app/Shared/order-offers'
import { popularDishIds } from '../functions/place-details'
import { matchDishDietary } from '../functions/place-ux'

/*
 * What the native place screen works out from a menu and a basket, with no
 * request and no screen state: which dishes a search and a diet filter leave,
 * which offers to show, what a basket saves, what to suggest on the way to
 * checkout, and how a basket changes when a dish is added or taken out.
 */

export type MenuSection = Menu['sections'][number]
export type MenuDietFilter = 'all' | 'safe' | 'vegan' | 'vegetarian' | 'gluten_free' | 'halal'
export interface ViewerDietary { dietaryTags: string[], allergenExclusions: string[] }

export const MENU_DIET_FILTERS: Array<{ id: Exclude<MenuDietFilter, 'all'>, label: string }> = [
  { id: 'safe', label: 'desktop_app.hide_my_allergens' },
  { id: 'vegan', label: 'desktop_app.diet_vegan' },
  { id: 'vegetarian', label: 'desktop_app.diet_vegetarian' },
  { id: 'gluten_free', label: 'desktop_app.diet_gluten_free' },
  { id: 'halal', label: 'desktop_app.diet_halal' },
]

function dietary(item: MenuItem) {
  return item as unknown as { dietaryTags?: string[], allergens?: string[] }
}

/** Whether a dish holds something the reader said they avoid. */
export function dishHasWarning(item: MenuItem, viewer: ViewerDietary): boolean {
  return matchDishDietary(dietary(item), viewer).warnings.length > 0
}

/** The line under a dish: what it holds that the reader avoids, or which of their diets it suits. */
export function dishDietLine(copy: Pick<I18n, 't'>, item: MenuItem, viewer: ViewerDietary): string {
  const badges = matchDishDietary(dietary(item), viewer)
  if (badges.warnings.length > 0)
    return copy.t('story.place_allergen_warn', { allergen: badges.warnings[0] })
  if (badges.matches.length > 0)
    return copy.t('story.place_matches_diet', { tag: badges.matches[0] })
  return ''
}

/** The sections a menu search and a diet filter leave, without the ones they empty. */
export function filterMenuSections(sections: MenuSection[], query: string, diet: MenuDietFilter, viewer: ViewerDietary): MenuSection[] {
  const needle = query.trim().toLowerCase()
  if (!needle && diet === 'all')
    return sections
  const norm = (value: unknown) => String(value ?? '').toLowerCase().replace(/[-_\s]+/g, '-')
  return sections
    .map(section => ({
      ...section,
      items: (section.items || []).filter((item) => {
        if (needle && !`${item.name} ${item.description || ''}`.toLowerCase().includes(needle))
          return false
        if (diet === 'safe')
          return !dishHasWarning(item, viewer)
        if (diet !== 'all') {
          const raw = (item as { dietaryTags?: unknown }).dietaryTags
          const tags: string[] = Array.isArray(raw) ? raw.map(norm) : []
          const text = norm(`${item.name} ${item.description || ''}`)
          const target = norm(diet)
          return tags.includes(target) || text.includes(target)
        }
        return true
      }),
    }))
    .filter(section => section.items.length > 0)
}

function menuItems(menu: Menu | null | undefined): MenuItem[] {
  return (menu?.sections ?? []).flatMap(section => section.items)
}

/** The dishes on offer, while nobody is searching. */
export function exclusiveDeals(menu: Menu | null, query: string): MenuItem[] {
  if (!menu || query.trim())
    return []
  return menuItems(menu).filter(item => Boolean(item.offer)).slice(0, 6)
}

/** Offers picked for this basket, while nobody is searching. */
export function offersForYou(menu: Menu | null, query: string, cart: NativeBasketLine[]): MenuItem[] {
  if (!menu || query.trim())
    return []
  const all = Array.isArray(menu.offersForYou) && menu.offersForYou.length > 0 ? menu.offersForYou : menuItems(menu)
  const inCartIds = new Set(cart.map(line => Number(line.productId)))
  return selectOffersForYou(all, inCartIds, 6)
}

/** What the offers on the dishes in a basket take off it. */
export function basketSavingsCents(menu: Menu | null, cart: NativeBasketLine[]): number {
  if (!menu)
    return 0
  const byId = new Map(menuItems(menu).map(item => [item.id, item]))
  return cart.reduce((sum, line) => {
    const item = byId.get(line.productId)
    if (!item?.offer)
      return sum
    return sum + evaluateLineOffer(line.unitCents, line.quantity, item.offer).savingsCents
  }, 0)
}

/** Only dishes the place's own orders made popular: the whole menu is right below. */
export function popularMenuItems(menu: Menu | null, topDishIds: number[]): MenuItem[] {
  const items = menuItems(menu)
  const byId = new Map(items.map(item => [item.id, item]))
  return popularDishIds(topDishIds, items.map(item => ({ id: item.id, favourite: item.popular })))
    .map(id => byId.get(id)!)
}

/**
 * What to offer on the way to checkout, the same choice the web basket makes:
 * the dishes this place sells most, then the cheap end of the menu where sides
 * and drinks live. Nothing already in the basket or off the menu right now.
 */
export function addonSuggestions(menu: Menu | null, cart: NativeBasketLine[]): number[] {
  const chosen = new Set(cart.map(line => line.productId))
  const open = menuItems(menu).filter(item => !chosen.has(item.id) && item.availableAtMenuTime !== false)
  const popular = open.filter(item => item.popular)
  const rest = open.filter(item => !item.popular).sort((a, b) => a.priceCents - b.priceCents)
  return [...popular, ...rest].slice(0, 5).map(item => item.id)
}

/** The dishes behind some ids, in that order, leaving out any no longer on the menu. */
export function menuItemsByIds(menu: Menu | null, ids: number[]): MenuItem[] {
  const byId = new Map(menuItems(menu).map(item => [item.id, item]))
  return ids.map(id => byId.get(id)).filter((item): item is MenuItem => Boolean(item))
}

/** How many of each dish the basket holds, whatever was chosen with it. */
export function basketQuantities(cart: NativeBasketLine[]): Record<number, number> {
  const counts: Record<number, number> = {}
  for (const line of cart)
    counts[line.productId] = (counts[line.productId] ?? 0) + line.quantity
  return counts
}

/**
 * The basket with a dish added, as chosen. The same dish with the same
 * choices and note is one line whose quantity grows; a line is never taken
 * past the most one line may hold, which is answered with 'limit'.
 */
export function basketWithDish(cart: NativeBasketLine[], item: MenuItem, picked: Record<number, number[]>, notes: string, quantity = 1): NativeBasketLine[] | 'limit' {
  const qty = Math.max(1, Math.min(MAX_LINE_QUANTITY, quantity))
  const line = buildConfiguredLine(item, qty, picked, notes)
  const key = JSON.stringify([line.productId, line.modifierIds, line.notes])
  const existing = cart.find(entry => entry.key === key)
  if (existing && existing.quantity + qty > MAX_LINE_QUANTITY)
    return 'limit'
  return existing
    ? cart.map(entry => entry.key === key ? { ...entry, quantity: entry.quantity + qty } : entry)
    : [...cart, { ...line, key, unitCents: Math.round(configuredLineCents(item, { ...line, quantity: 1 })) } as NativeBasketLine]
}

/** The basket with one more of a line, or 'limit' when it holds the most a line may. Unknown lines leave it as it is. */
export function basketWithOneMore(cart: NativeBasketLine[], key: string): NativeBasketLine[] | 'limit' {
  const line = cart.find(entry => entry.key === key)
  if (!line)
    return cart
  if (line.quantity >= MAX_LINE_QUANTITY)
    return 'limit'
  return cart.map(entry => entry.key === key ? { ...entry, quantity: entry.quantity + 1 } : entry)
}

/** The basket with one fewer of a line: the last one takes the line out. */
export function basketWithOneLess(cart: NativeBasketLine[], key: string): NativeBasketLine[] {
  return cart.flatMap(line => line.key === key
    ? (line.quantity > 1 ? [{ ...line, quantity: line.quantity - 1 }] : [])
    : [line])
}

/** The line a dish was last added on, the one a quick "-" takes from. */
export function lastLineOf(cart: NativeBasketLine[], productId: number): NativeBasketLine | undefined {
  return [...cart].reverse().find(line => line.productId === productId)
}

/** "Loved by Ana and 3 others": the people this reader follows who rated the place well. */
export function proofLabel(copy: Pick<I18n, 't'>, entry: { tasters?: Array<{ name: string }>, count?: number, people?: Array<{ name: string }>, total?: number } | undefined): string {
  const people = Array.isArray(entry?.tasters) ? entry!.tasters : Array.isArray(entry?.people) ? entry!.people : []
  const [first, second] = people
  if (!first)
    return ''
  const total = Number(entry?.count || entry?.total || people.length)
  if (total === 1)
    return copy.t('social.loved_by_one', { first: first.name })
  if (total === 2 && second)
    return copy.t('social.loved_by_two', { first: first.name, second: second.name })
  return copy.t('social.loved_by_many', { first: first.name, count: Math.max(1, total - 1) })
}

/** The place as the screen shows it, from its listing and (when it sells online) its menu. */
export function placeFromListing(detail: any, catalogue: Menu | null) {
  const business = detail.business
  return {
    ...business,
    photo: catalogue?.business.photo || business.hero_image,
    priceTier: business.price_tier,
    ratingAverage: business.rating_average,
    ratingCount: business.rating_count,
    isPartner: Boolean(business.is_partner),
    ordersPaused: detail.ordersPaused,
    openState: detail.status?.state,
    closesInMinutes: detail.status?.closesInMinutes,
    currency: detail.currency,
    offersDelivery: catalogue?.business.offersDelivery,
    offersPickup: catalogue?.business.offersPickup,
    offersDineIn: catalogue?.business.offersDineIn,
  }
}

export interface PlaceExtras { acceptsWaitlist: boolean, hasLoyalty: boolean, topDishIds: number[], dietaryTags: string[] }

/** What the place's listing says beyond the menu: the side panels on the web page. */
export function placeExtrasFrom(detail: any): PlaceExtras {
  return {
    acceptsWaitlist: detail.acceptsWaitlist === true,
    hasLoyalty: Boolean(detail.loyaltyProgram),
    topDishIds: Array.isArray(detail.topDishes) ? detail.topDishes.map((dish: { productId: unknown }) => Number(dish.productId)) : [],
    dietaryTags: Array.isArray(detail.menu)
      ? detail.menu.flatMap((section: { items?: Array<{ dietaryTags?: unknown }> }) => (section.items ?? []).flatMap(item => Array.isArray(item.dietaryTags) ? item.dietaryTags.map(String) : []))
      : [],
  }
}
