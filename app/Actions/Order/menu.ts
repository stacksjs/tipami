import { isKitchenPaused } from '@stacksjs/commerce/kitchen-status'
import { popularMenuProducts } from '../../Queries/Order/menu'
import { kitchenPrepMinutes } from './order-times'
import { db } from '@stacksjs/database'
import type { CrossSellGroups, ModifierGroupLayout, PopularModifierPreset } from '../../Shared/commerce-extensions'
import type { ItemOffer } from '../../Shared/order-offers'
import { classifyModifierGroupLayout, rankPopularModifierPresets, selectCrossSellGroups } from '../../Shared/commerce-extensions'
import { formatMoney } from '../../Shared/money'
import { parseMerchantItemOffers, selectOffersForYou } from '../../Shared/order-offers'
import { getMarketplaceConfig } from '../Config/marketplace'
import type { MembershipPassBilling } from '../Loyalty/membership-pass'
import { membershipPassBilling } from '../Loyalty/membership-pass'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { dishIcon, visualFor } from '../Business/identity'
import { dishPhotoFor } from '../Business/imagery'
import { publicCoordinates } from '../Business/privacy'
import type { AllergyPolicyView } from '../Dine/reservations'
import { diningProfileFor } from '../Dine/reservations'
import { currentLocale, translateFor } from '../Locale/translate'
import { menuAvailability } from './menu-availability'
import type { ModifierCombo } from './modifier-combos'
import { modifierCombos } from './modifier-combos'

/**
 * A business's menu, shaped for the ordering screen.
 *
 * Sections in the order the kitchen sends them, items with their modifier
 * groups, and each group's constraints so the client can enforce them while
 * someone is choosing rather than only on submit. The server enforces them
 * again at placement, because a client-side rule is a courtesy and not a check.
 */

export interface MenuOption {
  id: number
  name: string
  priceDeltaCents: number
  isDefault: boolean
  photo: string
}

export interface MenuGroup {
  id: number
  name: string
  description: string
  min: number
  max: number
  allowsQuantity?: boolean
  layout: ModifierGroupLayout
  options: MenuOption[]
}

export interface MenuItem {
  id: number
  name: string
  description: string
  priceCents: number
  prepMinutes: number
  availableAtMenuTime: boolean
  timed: boolean
  /** Among the dishes this place sells most. Counted from its own orders, never set by hand. */
  popular: boolean
  allergens: string[]
  /** What the dish is (vegan, gluten-free, halal...), as the merchant tagged it. A buyer's diet is matched against these. */
  dietaryTags: string[]
  /** A glyph for the dish, so a menu of twenty rows can be scanned. */
  iconClass: string
  /**
   * A photograph of the kind of dish this is.
   *
   * Stock, and keyed on the dish's own name rather than the restaurant's
   * cuisine, so a pizzeria's salad is a salad. Empty when the image build has
   * not run, which the markup treats as "draw the glyph instead".
   */
  photo: string
  photoSrcset: string
  photoBlur: string
  groups: MenuGroup[]
  popularPresets: PopularModifierPreset[]
  photoRewardCents: number
  allergyPolicy: AllergyPolicyView
  offer?: ItemOffer | null
  approvalPercent?: number | null
  approvalCount?: number
}

/** Just the parts of a processed image a menu row uses. */
function dishPhoto(name: string, cuisine: string): { photo: string, photoSrcset: string, photoBlur: string } {
  const image = dishPhotoFor(name, cuisine)

  return { photo: image.photo, photoSrcset: image.photoSrcset, photoBlur: image.photoBlur }
}

export interface Menu {
  business: {
    id: number
    slug: string
    name: string
    currency: string
    market: string
    ordersPaused: boolean
    marketPaused: boolean
    kitchenPausedUntil: string | null
    prepTimeMinutes: number
    minimumOrderCents: number
    offersDelivery: boolean
    offersPickup: boolean
    offersDineIn: boolean
    latitude: number
    longitude: number
    /** The photograph and the colour behind it; see Business/identity.ts. */
    photoId: string
    /** Smallest variant, for `src`. */
    photo: string
    /** Every variant, for `srcset`. */
    photoSrcset: string
    /** SplatHash, base64 - decoded in the browser to fill the frame. */
    photoBlur: string
    photoWidth: number
    photoHeight: number
    hue: number
    hueEnd: number
    icon: string
    iconClass: string
    monogram: string
  }
  sections: Array<{ name: string, items: MenuItem[] }>
  crossSell: CrossSellGroups<MenuItem>
  offersForYou: MenuItem[]
  passConfig: {
    /** How the pass is sold here, or null when it cannot be bought. See `Loyalty/membership-pass.ts`. */
    billing: MembershipPassBilling | null
    minOrderCents: number
    monthlyCents: number
    autonomousDeliveryEnabled: boolean
    zeroTipWhenMatched: boolean
  }
}

/** The same catalog visibility applies to the place page and the ordering API. */
export async function menuProducts(businessId: number): Promise<Array<Record<string, unknown>>> {
  return await db.selectFrom('products')
    .where('business_id', '=', businessId)
    .where('is_available', '=', 1)
    .where('archived_at', 'is', null)
    .selectAll()
    .execute()
}

/** How many dishes may call themselves popular. More than this and the word stops meaning anything. */
const POPULAR_LIMIT = 6

/**
 * The dishes this place has sold most, from orders that were not cancelled.
 *
 * A place with no orders has no popular dishes. A badge that every dish wears
 * on a new menu, or that somebody ticked in a form, tells a buyer nothing.
 */
async function popularProducts(businessId: number): Promise<Set<number>> {
  const rows = await popularMenuProducts(businessId, POPULAR_LIMIT)

  return new Set(rows.map(row => Number(row.id)))
}

/** "12 people", "50+ people": how many buyers ordered a preset, rounded down to a band once it is large. */
function popularPresetCountLabel(count: number, locale: string): string {
  const n = Math.max(1, Math.round(Number(count) || 0))
  if (n === 1)
    return translateFor('dish_drawer.preset_people_one', locale)
  const band = n >= 100 ? Math.floor(n / 50) * 50 : n >= 50 ? 50 : n >= 20 ? 20 : n >= 10 ? 10 : 0
  return band
    ? translateFor('dish_drawer.preset_people_over', locale, { count: band })
    : translateFor('dish_drawer.preset_people', locale, { count: n })
}

export async function menuFor(slug: string, at = new Date(), locale?: string): Promise<Menu | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const businessId = Number(business.id)

  /*
   * The business's own identity, so an untagged dish falls back to the
   * category rather than to a generic plate: a coffee shop's items still read
   * as a coffee shop's.
   */
  const businessVisual = visualFor({
    name: business.name,
    slug: business.slug,
    type: business.type,
    cuisine: business.cuisine,
  })

  // What the restaurant sells, for dishes whose own name says nothing a photo
  // library recognises - "Margherita" is a pizza only if you already know.
  const businessCuisine = String(business.cuisine ?? '')

  const [market, rows, popular] = await Promise.all([
    db.selectFrom('markets')
      .where('id', '=', Number(business.market_id))
      .select(['currency', 'slug', 'orders_paused', 'timezone'])
      .executeTakeFirst(),
    menuProducts(businessId),
    popularProducts(businessId),
  ])

  const catIds = [...new Set(rows.map(r => Number(r.category_id ?? 0)).filter(id => id > 0))]
  const rawCategories = catIds.length > 0
    ? await db.selectFrom('categories')
        .where('id', 'in', catIds)
        .select(['id', 'name', 'display_order'])
        .execute()
    : []

  const categories = rawCategories as Array<Record<string, unknown>>
  const categoryById = new Map(categories.map(category => [Number(category.id), category]))

  // Timed availability and the modifier groups concurrently; the modifier
  // queries are skipped altogether when a business has no active menu items.
  const [availability, groupsByProduct] = await Promise.all([
    menuAvailability(businessId, localTime(at, marketTimezone(market?.timezone))),
    modifierGroupsByProduct(rows.map(row => Number(row.id)), businessCuisine),
  ])

  // How each dish has really been ordered, for its "Most popular" presets.
  const combosByProduct = groupsByProduct.size > 0
    ? await modifierCombos([...groupsByProduct.keys()])
    : new Map<number, ModifierCombo[]>()
  const presetLocale = locale ?? currentLocale()

  const diningProfile = diningProfileFor(business, String(market?.currency ?? 'usd'), locale)
  const marketplaceCfg = await getMarketplaceConfig()
  const currency = String(market?.currency ?? 'usd')
  const businessRatingAvg = Number(business.rating_average ?? 0)
  const businessRatingCount = Number(business.rating_count ?? 0)
  const items: MenuItemContext = {
    availability,
    popular,
    groupsByProduct,
    combosByProduct,
    presetCountLabel: (count: number) => popularPresetCountLabel(count, presetLocale),
    businessIcon: businessVisual.icon,
    businessCuisine,
    diningProfile,
    merchantOffers: parseMerchantItemOffers(business.features_json, {
      translate: (key, values) => translateFor(key, presetLocale, values),
      money: cents => formatMoney(cents, currency, presetLocale, { trimZeroCents: true }),
    }),
    defaultApproval: businessRatingCount > 0 && businessRatingAvg > 0
      ? Math.max(60, Math.min(99, Math.round((businessRatingAvg / 5) * 100)))
      : null,
    businessRatingCount,
  }

  const sections = new Map<string, { order: number, items: MenuItem[] }>()
  for (const row of rows) {
    const category = categoryById.get(Number(row.category_id))
    const name = String(category?.name ?? 'Menu')
    const section = sections.get(name) ?? { order: Number(category?.display_order ?? 99), items: [] }
    section.items.push(menuItem(row, items))
    sections.set(name, section)
  }

  const orderedSections = [...sections.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([name, section]) => ({ name, items: section.items }))
  const allItems = orderedSections.flatMap(section => section.items)
  const marketPaused = Number(market?.orders_paused) === 1
  const until = String(business.orders_paused_until ?? '')
  const kitchenPausedUntil = isKitchenPaused(until, at) ? until : null
  const monthlyCents = Number(marketplaceCfg.membershipPass.monthlyCents[currency.toLowerCase() === 'eur' ? 'eur' : 'usd'] ?? 799)

  return {
    business: {
      id: businessId,
      slug: String(business.slug),
      name: String(business.name),
      currency,
      market: String(market?.slug ?? ''),
      ordersPaused: marketPaused || kitchenPausedUntil !== null,
      marketPaused,
      kitchenPausedUntil,
      prepTimeMinutes: kitchenPrepMinutes(business),
      minimumOrderCents: Number(business.minimum_order_cents ?? 0),
      offersDelivery: Number(business.offers_delivery) === 1,
      offersPickup: Number(business.offers_pickup) === 1,
      offersDineIn: Number(business.offers_dine_in) === 1,
      ...publicCoordinates(business.latitude, business.longitude, business.type),
      ...businessVisual,
      iconClass: `i-hugeicons-${businessVisual.icon}`,
    },
    sections: orderedSections,
    crossSell: selectCrossSellGroups(orderedSections, -1),
    offersForYou: selectOffersForYou(allItems, new Set(), 6),
    passConfig: {
      billing: marketplaceCfg.features.membershipPass ? membershipPassBilling() : null,
      minOrderCents: marketplaceCfg.membershipPass.minOrderCents,
      monthlyCents,
      autonomousDeliveryEnabled: marketplaceCfg.autonomousDelivery.enabled,
      zeroTipWhenMatched: marketplaceCfg.autonomousDelivery.zeroTipWhenMatched,
    },
  }
}

/** Each dish's modifier groups, in order, with the options still offered in each. */
async function modifierGroupsByProduct(productIds: number[], businessCuisine: string): Promise<Map<number, MenuGroup[]>> {
  const groupsByProduct = new Map<number, MenuGroup[]>()
  if (productIds.length === 0)
    return groupsByProduct

  const groups = await db.selectFrom('modifier_groups')
    .where('product_id', 'in', productIds)
    .where('deleted_at', 'is', null)
    .orderBy('position').orderBy('id')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  const options = groups.length > 0
    ? await db.selectFrom('modifiers')
        .where('modifier_group_id', 'in', groups.map(group => Number(group.id)))
        .where('is_available', '=', 1)
        .where('deleted_at', 'is', null)
        .orderBy('position').orderBy('id')
        .selectAll()
        .execute() as Array<Record<string, unknown>>
    : []

  const optionsByGroup = new Map<number, MenuOption[]>()
  for (const option of options) {
    const groupId = Number(option.modifier_group_id)
    const list = optionsByGroup.get(groupId) ?? []
    const optionName = String(option.name)
    list.push({
      id: Number(option.id),
      name: optionName,
      priceDeltaCents: Number(option.price_delta_cents ?? 0),
      isDefault: Number(option.is_default) === 1,
      photo: dishPhoto(optionName, businessCuisine).photo,
    })
    optionsByGroup.set(groupId, list)
  }

  for (const group of groups) {
    const productId = Number(group.product_id)
    const list = groupsByProduct.get(productId) ?? []
    const groupOptions = optionsByGroup.get(Number(group.id)) ?? []
    const baseGroup = {
      id: Number(group.id),
      name: String(group.name),
      description: String(group.description ?? ''),
      min: Number(group.min_selections ?? 0),
      max: Number(group.max_selections ?? 1),
      allowsQuantity: Number(group.allows_quantity) === 1,
      options: groupOptions,
    }
    list.push({
      ...baseGroup,
      layout: classifyModifierGroupLayout(baseGroup),
    })
    groupsByProduct.set(productId, list)
  }

  return groupsByProduct
}

/** What every dish on one menu is built from. */
interface MenuItemContext {
  availability: Awaited<ReturnType<typeof menuAvailability>>
  popular: Set<number>
  groupsByProduct: Map<number, MenuGroup[]>
  combosByProduct: Map<number, ModifierCombo[]>
  presetCountLabel: (count: number) => string
  businessIcon: string
  businessCuisine: string
  diningProfile: ReturnType<typeof diningProfileFor>
  merchantOffers: ReturnType<typeof parseMerchantItemOffers>
  defaultApproval: number | null
  businessRatingCount: number
}

/** One dish as the ordering screen shows it. */
function menuItem(row: Record<string, unknown>, context: MenuItemContext): MenuItem {
  const productId = Number(row.id)
  const itemGroups = context.groupsByProduct.get(productId) ?? []
  // A combination with a modifier the dish no longer offers cannot be
  // ordered again, so it is left out whole rather than shown without it.
  const offered = new Set(itemGroups.flatMap(group => group.options.map(option => option.id)))
  const presets = rankPopularModifierPresets(
    { groups: itemGroups },
    (context.combosByProduct.get(productId) ?? []).filter(combo => combo.modifierIds.every(id => offered.has(id))),
    3,
    context.presetCountLabel,
  )
  const popular = context.popular.has(productId)

  return {
    id: productId,
    name: String(row.name),
    description: String(row.description ?? ''),
    priceCents: Number(row.price ?? 0),
    prepMinutes: Number(row.preparation_time ?? 0),
    availableAtMenuTime: context.availability.available(productId, Number(row.category_id)),
    timed: context.availability.timed(productId, Number(row.category_id)),
    popular,
    allergens: parseStringList(row.allergens),
    dietaryTags: parseStringList(row.dietary_tags),
    iconClass: `i-hugeicons-${dishIcon(row.name, row.description, context.businessIcon)}`,
    ...dishPhoto(String(row.name), context.businessCuisine),
    groups: itemGroups,
    popularPresets: presets,
    photoRewardCents: context.diningProfile.photoRewardCents,
    allergyPolicy: context.diningProfile.allergyPolicy,
    offer: context.merchantOffers.get(productId) ?? null,
    approvalPercent: popular ? context.defaultApproval : null,
    approvalCount: popular ? context.businessRatingCount : 0,
  }
}

/**
 * Allergens and dietary tags are stored as JSON strings.
 *
 * Parsed defensively: the column is a plain string, and a row written by hand
 * or by an older seed can hold anything. An allergen list that throws would
 * take down the whole menu, which is a worse outcome than showing none.
 */
function parseStringList(value: unknown): string[] {
  if (typeof value !== 'string' || value.trim() === '')
    return []

  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  }
  catch {
    return []
  }
}
