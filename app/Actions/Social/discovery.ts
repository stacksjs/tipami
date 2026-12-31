import { db, sql } from '@stacksjs/database/runtime'
import { cache } from '@stacksjs/cache'
import {
  dishSignalRows,
  featuredListRows,
  featuredTasterRows,
  followedProofRows,
  listPreviewRows,
  overlappingPlaces,
  recentlyOrderedPlaces,
  trendingDishRows,
} from '../../Queries/Social/discovery'
import type { Region } from '../Business/regions'
import { visualFor } from '../Business/identity'
import { dishPhotoFor } from '../Business/imagery'
import { customerIdsForBuyer } from '../Visitor/identity'
import { followedTasterIds } from './lists'
import { personMark, publicHandles } from './profile'
import { regionalBusinessIds } from './region'

/**
 * Social discovery helpers: active local tasters to follow and neighborhood
 * curated lists worth browsing. Read directly from the existing profile,
 * review, follow, and list tables so Web, iOS, Android, and macOS Desktop all
 * render the exact same live social graph.
 */

export interface FeaturedTaster {
  handle: string
  name: string
  initials: string
  hue: number
  avatar: string
  city: string
  bio: string
  counts: { reviews: number, photos: number, lists: number, followers: number }
  /** How many saved or reviewed places the current viewer has in common with this taster. */
  overlapCount: number
  isFollowing: boolean
  isMe: boolean
}

export interface FollowedPlaceProof {
  count: number
  tasters: Array<{
    name: string
    handle: string | null
    initials: string
    hue: number
    avatar: string
    rating: number | null
    listTitle: string | null
  }>
}

export interface TrendingDish {
  dishName: string
  businessSlug: string
  businessName: string
  city: string
  cuisine: string
  priceCents: number
  currency: string
  mentions: number
  ratingAverage: number
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

export interface FeaturedListPlace {
  slug: string
  name: string
  cuisine: string
  city: string
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

export interface FeaturedCuratedList {
  slug: string
  title: string
  description: string
  city: string
  itemCount: number
  author: {
    name: string
    handle: string | null
    initials: string
    hue: number
    avatar: string
  }
  previewPlaces: FeaturedListPlace[]
}

/**
 * Public local tasters who have shared reviews or curated lists.
 *
 * When `market` is supplied, tasters active in that market come first, falling
 * back to all active public tasters if a market is brand new.
 */
export async function featuredTasters(options: {
  region?: Region
  market?: string
  query?: string
  viewerUserId?: number | null
  limit?: number
} = {}): Promise<FeaturedTaster[]> {
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 8), 1), 24)
  const market = options.region ? '' : options.market?.trim() || ''
  const search = options.query?.trim() || ''
  const regionPlaces = options.region && await regionalBusinessIds(options.region)

  const tasterRows = await featuredTasterRows(market, search, regionPlaces, limit)

  const followed = options.viewerUserId
    ? new Set(await followedTasterIds(options.viewerUserId))
    : new Set<number>()

  const overlapByUser = new Map<number, number>()
  if (options.viewerUserId && tasterRows.length > 0) {
    const tasterIds = tasterRows.map(r => Number(r.user_id)).filter(id => id !== options.viewerUserId)
    if (tasterIds.length > 0) {
      const overlapRows = await overlappingPlaces(tasterIds, options.viewerUserId).catch(() => [])
      for (const r of overlapRows)
        overlapByUser.set(Number(r.other_uid), Number(r.overlap ?? 0))
    }
  }

  return tasterRows.map((row) => {
    const userId = Number(row.user_id)
    const name = String(row.name ?? '')
    return {
      handle: String(row.handle),
      name,
      ...personMark(name),
      city: String(row.city ?? ''),
      bio: String(row.bio ?? ''),
      counts: {
        reviews: Number(row.review_count ?? 0),
        photos: Number(row.photo_count ?? 0),
        lists: Number(row.list_count ?? 0),
        followers: Number(row.follower_count ?? 0),
      },
      overlapCount: overlapByUser.get(userId) ?? 0,
      isFollowing: followed.has(userId),
      isMe: options.viewerUserId != null && Number(options.viewerUserId) === userId,
    }
  })
}

/**
 * Public curated neighborhood food lists with cover previews.
 */
export async function featuredCuratedLists(options: {
  region?: Region
  market?: string
  limit?: number
} = {}): Promise<FeaturedCuratedList[]> {
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 6), 1), 24)
  const market = options.region ? '' : options.market?.trim() || ''
  const regionPlaces = options.region && await regionalBusinessIds(options.region)

  const listRows = await featuredListRows(market, regionPlaces, limit)

  if (listRows.length === 0)
    return []

  const listIds = listRows.map(row => Number(row.id))

  const [itemRows, handles] = await Promise.all([
    listPreviewRows(listIds, regionPlaces),
    publicHandles(listRows.map(row => Number(row.user_id))),
  ])

  const placesByList = new Map<number, FeaturedListPlace[]>()
  for (const item of itemRows) {
    const listId = Number(item.curated_list_id)
    const bucket = placesByList.get(listId) ?? []
    if (bucket.length >= 3)
      continue
    const visual = visualFor({ name: item.name, slug: item.slug, type: item.type, cuisine: item.cuisine })
    bucket.push({
      slug: String(item.slug),
      name: String(item.name),
      cuisine: String(item.cuisine ?? ''),
      city: String(item.city ?? ''),
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
    })
    placesByList.set(listId, bucket)
  }

  return listRows.map((row) => {
    const id = Number(row.id)
    const userId = Number(row.user_id)
    const authorName = String(row.author_name ?? 'Local Taster')
    return {
      slug: String(row.slug),
      title: String(row.title),
      description: String(row.description ?? ''),
      city: String(row.city ?? ''),
      itemCount: Number(row.item_count ?? 0),
      author: {
        name: authorName,
        handle: handles.get(userId) ?? null,
        ...personMark(authorName),
      },
      previewPlaces: placesByList.get(id) ?? [],
    }
  })
}

/**
 * Social proof from people the signed-in viewer follows, keyed by business slug.
 * Surfaces on Discover cards and Place headers ("Maya and Daniel rated this 5★").
 */
export async function followedProofForBusinesses(
  viewerUserId: number,
  businessSlugs?: string[],
): Promise<Record<string, FollowedPlaceProof>> {
  const followed = await followedTasterIds(viewerUserId)
  if (followed.length === 0)
    return {}

  const [reviewRows, listRows] = await followedProofRows(followed, businessSlugs)

  const allUserIds = [...reviewRows, ...listRows].map(r => Number(r.user_id))
  const handles = await publicHandles(allUserIds)

  const bySlug = new Map<string, Map<number, FollowedPlaceProof['tasters'][number]>>()
  const put = (slug: string, userId: number, name: string, rating: number | null, listTitle: string | null) => {
    let map = bySlug.get(slug)
    if (!map) {
      map = new Map()
      bySlug.set(slug, map)
    }
    const existing = map.get(userId)
    if (existing) {
      if (rating !== null && (existing.rating === null || rating > existing.rating))
        existing.rating = rating
      if (listTitle && !existing.listTitle)
        existing.listTitle = listTitle
      return
    }
    map.set(userId, {
      name,
      handle: handles.get(userId) ?? null,
      ...personMark(name),
      rating,
      listTitle,
    })
  }

  for (const r of reviewRows)
    put(String(r.slug), Number(r.user_id), String(r.name ?? 'Taster'), Number(r.rating ?? 5), null)
  for (const r of listRows)
    put(String(r.slug), Number(r.user_id), String(r.name ?? 'Taster'), null, String(r.list_title ?? ''))

  const out: Record<string, FollowedPlaceProof> = {}
  for (const [slug, map] of bySlug.entries()) {
    const tasters = [...map.values()]
    out[slug] = { count: tasters.length, tasters: tasters.slice(0, 4) }
  }
  return out
}

interface DishSignal { productId: number, orders: number, picks: number }

/** How far back an order still says what people are eating now. */
const TRENDING_DAYS = 30
/** Seconds a market's counts are reused. What can be ordered right now is never cached. */
const TRENDING_CACHE_SECONDS = 300
/** More than any rail shows, so dishes that sell out leave others to take their place. */
const TRENDING_SIGNALS = 200

/** The dishes of a market people have ordered lately or put on their lists, strongest first. */
async function dishSignals(market: string): Promise<DishSignal[]> {
  const key = `social:trending-dishes:${market || 'all'}`
  const cached = await cache.get<DishSignal[]>(key)
  if (Array.isArray(cached))
    return cached

  const found = await dishSignalRows(market, TRENDING_DAYS, TRENDING_SIGNALS)

  const signals = found.map(row => ({ productId: Number(row.product_id), orders: Number(row.orders), picks: Number(row.picks) }))
  await cache.set(key, signals, TRENDING_CACHE_SECONDS)
  return signals
}

/**
 * Most loved / ordered dishes in a market for the homepage Trending Dishes rail,
 * filled up with dishes from its best rated kitchens while few have been ordered.
 */
export async function trendingDishes(options: {
  market?: string
  limit?: number
} = {}): Promise<TrendingDish[]> {
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 6), 1), 16)
  const market = options.market?.trim() || ''
  const signals = await dishSignals(market)

  const items = await trendingDishRows(JSON.stringify(signals), market, limit)

  return items.map((row) => {
    const slug = String(row.business_slug)
    const visual = visualFor({ name: row.dish_name, slug, type: row.business_type, cuisine: row.cuisine })
    return {
      dishName: String(row.dish_name),
      businessSlug: slug,
      businessName: String(row.business_name),
      city: String(row.city ?? ''),
      cuisine: String(row.cuisine ?? ''),
      priceCents: Number(row.price_cents ?? 0),
      currency: String(row.currency ?? 'usd'),
      mentions: Number(row.order_mentions) + Number(row.list_mentions),
      ratingAverage: Number(row.rating_average ?? 0),
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
    }
  })
}

export interface OrderAgainPlace {
  slug: string
  name: string
  etaMinutes: number
  photo: string
  photoBlur: string
  hue: number
  hueEnd: number
  icon: string
}

export interface DishCravingTile {
  name: string
  query: string
  photo: string
  photoBlur: string
  businessSlug: string | null
}

export interface TopCategoryItem {
  id: string
  label: string
  query: string
  type: string
  icon: string
  count: number
}

export interface SearchHubPayload {
  orderAgain: OrderAgainPlace[]
  hasPersonalOrderAgain?: boolean
  dishesYoullLove: DishCravingTile[]
  topCategories: TopCategoryItem[]
}

const CURATED_CRAVINGS = [
  { name: 'Acai Bowl', query: 'acai bowl', cuisine: 'cafe' },
  { name: 'Bagel', query: 'bagel', cuisine: 'bakery' },
  { name: 'Omelette', query: 'omelette', cuisine: 'breakfast' },
  { name: 'Matcha Latte', query: 'matcha', cuisine: 'cafe' },
  { name: 'Avocado Toast', query: 'avocado toast', cuisine: 'brunch' },
  { name: 'Breakfast Sandwich', query: 'breakfast sandwich', cuisine: 'bakery' },
  { name: 'Latte', query: 'latte', cuisine: 'coffee' },
  { name: 'Donut', query: 'donut', cuisine: 'bakery' },
  { name: 'Breakfast Burrito', query: 'burrito', cuisine: 'mexican' },
  { name: 'Steak and Eggs', query: 'steak', cuisine: 'american' },
]

/** Build the rich Search Hub payload (Order again, Dishes you'll love, Top categories). */
export async function searchHubData(options: {
  region: Region
  visitorToken?: unknown
  userId?: number | null
}): Promise<SearchHubPayload> {
  const customerIds = options.visitorToken || options.userId
    ? await customerIdsForBuyer(options.visitorToken, options.userId ?? null)
    : []

  const orderAgain: OrderAgainPlace[] = []
  const seenOrderAgain = new Set<string>()

  let hasPersonalOrderAgain = false

  if (customerIds.length > 0) {
    const recentOrdered = await recentlyOrderedPlaces(customerIds)
    hasPersonalOrderAgain = recentOrdered.length > 0

    for (const r of recentOrdered) {
      const slug = String(r.slug)
      seenOrderAgain.add(slug)
      const vis = visualFor({ name: r.name, slug, type: r.type, cuisine: r.cuisine })
      orderAgain.push({
        slug,
        name: String(r.name),
        etaMinutes: Math.max(10, Math.min(55, Number(r.prep_time_minutes ?? 20) + 5)),
        photo: vis.photo,
        photoBlur: vis.photoBlur,
        hue: vis.hue,
        hueEnd: vis.hueEnd,
        icon: vis.icon,
      })
    }
  }

  // Fill with top nearby partner kitchens so guests also see a rich "Order again" / popular row.
  if (orderAgain.length < 8) {
    const nearby = await db.selectFrom('businesses')
      .select(['slug', 'name', 'type', 'cuisine', 'prep_time_minutes'])
      .where('deleted_at', 'is', null)
      .where('is_partner', '=', 1)
      .where('latitude', '>=', options.region.latitude - 0.3)
      .where('latitude', '<=', options.region.latitude + 0.3)
      .where('longitude', '>=', options.region.longitude - 0.35)
      .where('longitude', '<=', options.region.longitude + 0.35)
      .orderBy('rating_average', 'desc')
      .orderBy('rating_count', 'desc')
      .limit(12)
      .execute()
    for (const r of nearby) {
      const slug = String(r.slug)
      if (seenOrderAgain.has(slug))
        continue
      seenOrderAgain.add(slug)
      const vis = visualFor({ name: r.name, slug, type: r.type, cuisine: r.cuisine })
      orderAgain.push({
        slug,
        name: String(r.name),
        etaMinutes: Math.max(12, Math.min(45, Number(r.prep_time_minutes ?? 20) + 4)),
        photo: vis.photo,
        photoBlur: vis.photoBlur,
        hue: vis.hue,
        hueEnd: vis.hueEnd,
        icon: vis.icon,
      })
      if (orderAgain.length >= 8)
        break
    }
  }

  const dishesYoullLove: DishCravingTile[] = []
  const seenDish = new Set<string>()
  const liveTrending = await trendingDishes({ market: options.region.market, limit: 6 }).catch(() => [])
  for (const d of liveTrending) {
    const key = d.dishName.toLowerCase()
    if (seenDish.has(key))
      continue
    seenDish.add(key)
    const img = dishPhotoFor(d.dishName, d.cuisine)
    dishesYoullLove.push({
      name: d.dishName,
      query: d.dishName,
      photo: img.photo || d.photo,
      photoBlur: img.photoBlur || d.photoBlur,
      businessSlug: d.businessSlug,
    })
  }
  for (const craving of CURATED_CRAVINGS) {
    if (dishesYoullLove.length >= 10)
      break
    const key = craving.name.toLowerCase()
    if (seenDish.has(key))
      continue
    seenDish.add(key)
    const img = dishPhotoFor(craving.name, craving.cuisine)
    dishesYoullLove.push({
      name: craving.name,
      query: craving.query,
      photo: img.photo,
      photoBlur: img.photoBlur,
      businessSlug: null,
    })
  }

  const countRows = await db.selectFrom('businesses')
    .select(['type', sql`COUNT(*)`.as('cnt')])
    .where('deleted_at', 'is', null)
    .where('latitude', '>=', options.region.latitude - 0.35)
    .where('latitude', '<=', options.region.latitude + 0.35)
    .where('longitude', '>=', options.region.longitude - 0.45)
    .where('longitude', '<=', options.region.longitude + 0.45)
    .groupBy('type')
    .execute()
  const countByType = new Map(countRows.map(r => [String(r.type), Number(r.cnt ?? 0)]))

  const topCategories: TopCategoryItem[] = [
    { id: 'breakfast', label: 'Breakfast and Brunch', query: 'breakfast', type: 'restaurant', icon: 'restaurant-01', count: countByType.get('restaurant') ?? 0 },
    { id: 'coffee', label: 'Coffee and Tea', query: '', type: 'cafe', icon: 'coffee-01', count: countByType.get('cafe') ?? 0 },
    { id: 'bakery', label: 'Bakery and Pastries', query: '', type: 'bakery', icon: 'bread-01', count: countByType.get('bakery') ?? 0 },
    { id: 'grocery', label: 'Grocery and Market', query: '', type: 'grocery', icon: 'shopping-basket-01', count: countByType.get('grocery') ?? 0 },
    { id: 'farm', label: 'Farms and Produce', query: '', type: 'farm', icon: 'plant-01', count: countByType.get('farm') ?? 0 },
    { id: 'home_kitchen', label: 'Home Kitchens', query: '', type: 'home_kitchen', icon: 'pot-01', count: countByType.get('home_kitchen') ?? 0 },
    { id: 'bars', label: 'Wine and Bars', query: '', type: 'bar', icon: 'drink', count: countByType.get('bar') ?? 0 },
  ]

  return { orderAgain, hasPersonalOrderAgain, dishesYoullLove, topCategories }
}
