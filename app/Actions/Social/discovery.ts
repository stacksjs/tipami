import { cache } from '@stacksjs/cache'
import type { Region } from '../Business/regions'
import { visualFor } from '../Business/identity'
import { dishPhotoFor } from '../Business/imagery'
import { customerIdsForBuyer } from '../Visitor/identity'
import { followedTasterIds } from './lists'
import { personMark, publicHandles } from './profile'
import { regionalBusinessCondition, regionalBusinessIds } from './region'
import { rows } from './rows'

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

  const marketScoreSql = market
    ? `EXISTS (
        SELECT 1 FROM business_reviews br
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        JOIN markets m ON m.id = b.market_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL AND m.slug = ?
      )`
    : '1'

  const queryParams: unknown[] = []
  if (market)
    queryParams.push(market)
  const searchWhere = search
    ? "AND (u.name LIKE ? ESCAPE '\\' OR p.city LIKE ? ESCAPE '\\' OR p.bio LIKE ? ESCAPE '\\' OR p.handle LIKE ? ESCAPE '\\')"
    : ''
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`
    queryParams.push(like, like, like, like)
  }
  if (regionPlaces)
    queryParams.push(regionPlaces, regionPlaces)
  queryParams.push(limit)

  const tasterRows = await rows(`
    SELECT
      p.user_id,
      p.handle,
      p.bio,
      p.city,
      u.name,
      (${marketScoreSql}) AS in_market,
      (
        SELECT COUNT(*) FROM business_reviews br
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ) AS review_count,
      (
        SELECT COUNT(*) FROM review_photos rp
        JOIN business_reviews br ON br.id = rp.business_review_id
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ) AS photo_count,
      (
        SELECT COUNT(*) FROM curated_lists cl
        WHERE cl.user_id = p.user_id AND cl.is_public = 1
      ) AS list_count,
      (
        SELECT COUNT(*) FROM taster_follows tf
        WHERE tf.followed_user_id = p.user_id
      ) AS follower_count
    FROM profiles p
    JOIN users u ON u.id = p.user_id
    WHERE p.is_public = 1
      ${searchWhere}
      AND (
        EXISTS (
          SELECT 1 FROM business_reviews br
          JOIN customers c ON c.id = br.customer_id
          ${regionPlaces ? 'JOIN businesses b ON b.id = br.business_id' : ''}
          WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL
            ${regionPlaces ? `AND b.deleted_at IS NULL AND ${regionalBusinessCondition}` : ''}
        )
        OR EXISTS (
          SELECT 1 FROM curated_lists cl
          ${regionPlaces ? 'JOIN curated_list_items cli ON cli.curated_list_id = cl.id JOIN businesses b ON b.id = cli.business_id' : ''}
          WHERE cl.user_id = p.user_id AND cl.is_public = 1
            ${regionPlaces ? `AND b.deleted_at IS NULL AND ${regionalBusinessCondition}` : ''}
        )
      )
    ORDER BY in_market DESC, (review_count * 2 + list_count * 3 + follower_count) DESC, p.user_id ASC
    LIMIT ?
  `, queryParams)

  const followed = options.viewerUserId
    ? new Set(await followedTasterIds(options.viewerUserId))
    : new Set<number>()

  const overlapByUser = new Map<number, number>()
  if (options.viewerUserId && tasterRows.length > 0) {
    const tasterIds = tasterRows.map(r => Number(r.user_id)).filter(id => id !== options.viewerUserId)
    if (tasterIds.length > 0) {
      const ph = tasterIds.map(() => '?').join(',')
      const overlapRows = await rows(`
        SELECT other_uid, COUNT(DISTINCT business_id) AS overlap
        FROM (
          SELECT c.user_id AS other_uid, br.business_id
          FROM business_reviews br
          JOIN customers c ON c.id = br.customer_id
          WHERE c.user_id IN (${ph}) AND br.is_published = 1 AND br.deleted_at IS NULL
          UNION
          SELECT c.user_id AS other_uid, f.business_id
          FROM favorites f
          JOIN customers c ON c.id = f.customer_id
          WHERE c.user_id IN (${ph})
        ) other_places
        WHERE other_places.business_id IN (
          SELECT br.business_id FROM business_reviews br JOIN customers c ON c.id = br.customer_id WHERE c.user_id = ? AND br.deleted_at IS NULL
          UNION
          SELECT f.business_id FROM favorites f JOIN customers c ON c.id = f.customer_id WHERE c.user_id = ?
        )
        GROUP BY other_uid
      `, [...tasterIds, ...tasterIds, options.viewerUserId, options.viewerUserId]).catch(() => [])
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

  const inMarketSql = market
    ? `EXISTS (
        SELECT 1 FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        JOIN markets m ON m.id = b.market_id
        WHERE cli.curated_list_id = cl.id AND m.slug = ? AND b.deleted_at IS NULL
      )`
    : '1'

  const queryParams: unknown[] = []
  if (market)
    queryParams.push(market)
  if (regionPlaces)
    queryParams.push(regionPlaces)
  queryParams.push(limit)

  const listRows = await rows(`
    SELECT
      cl.id,
      cl.slug,
      cl.title,
      cl.description,
      cl.city,
      cl.user_id,
      u.name AS author_name,
      (${inMarketSql}) AS in_market,
      (
        SELECT COUNT(*) FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
      ) AS item_count
    FROM curated_lists cl
    JOIN users u ON u.id = cl.user_id
    WHERE cl.is_public = 1
      AND EXISTS (
        SELECT 1 FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
          ${regionPlaces ? `AND ${regionalBusinessCondition}` : ''}
      )
    ORDER BY in_market DESC, item_count DESC, cl.id DESC
    LIMIT ?
  `, queryParams)

  if (listRows.length === 0)
    return []

  const listIds = listRows.map(row => Number(row.id))
  const placeholders = listIds.map(() => '?').join(',')

  const [itemRows, handles] = await Promise.all([
    rows(`
      SELECT
        cli.curated_list_id,
        b.slug, b.name, b.type, b.cuisine, b.city
      FROM curated_list_items cli
      JOIN businesses b ON b.id = cli.business_id
      WHERE cli.curated_list_id IN (${placeholders})
        AND b.deleted_at IS NULL
      ORDER BY ${regionPlaces ? `${regionalBusinessCondition} DESC, ` : ''}cli.position ASC, cli.id ASC
    `, regionPlaces ? [...listIds, regionPlaces] : listIds),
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

  const followedPh = followed.map(() => '?').join(',')
  const slugFilter = businessSlugs && businessSlugs.length > 0
    ? `AND b.slug IN (${businessSlugs.slice(0, 120).map(() => '?').join(',')})`
    : ''
  const slugParams = businessSlugs && businessSlugs.length > 0 ? businessSlugs.slice(0, 120) : []

  const [reviewRows, listRows] = await Promise.all([
    rows(`
      SELECT b.slug, u.id AS user_id, u.name, MAX(br.rating) AS rating
      FROM business_reviews br
      JOIN customers c ON c.id = br.customer_id
      JOIN users u ON u.id = c.user_id
      JOIN businesses b ON b.id = br.business_id
      WHERE c.user_id IN (${followedPh})
        AND br.is_published = 1
        AND br.deleted_at IS NULL
        AND br.rating >= 4
        AND b.deleted_at IS NULL
        ${slugFilter}
      GROUP BY b.slug, u.id
    `, [...followed, ...slugParams]),
    rows(`
      SELECT b.slug, u.id AS user_id, u.name, cl.title AS list_title
      FROM curated_list_items cli
      JOIN curated_lists cl ON cl.id = cli.curated_list_id
      JOIN users u ON u.id = cl.user_id
      JOIN businesses b ON b.id = cli.business_id
      WHERE cl.user_id IN (${followedPh})
        AND cl.is_public = 1
        AND b.deleted_at IS NULL
        ${slugFilter}
    `, [...followed, ...slugParams]),
  ])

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

  const inMarket = market ? 'AND b.market_id = (SELECT id FROM markets WHERE slug = ?)' : ''
  const found = await rows(`
    WITH signals AS (
      SELECT oi.product_id, COUNT(DISTINCT o.id) AS orders, 0 AS picks
      FROM orders o
      JOIN businesses b ON b.id = o.business_id
      JOIN order_items oi ON oi.order_id = o.id
      WHERE o.status NOT IN ('CANCELLED', 'REFUNDED') AND julianday(o.created_at) >= julianday('now', '-${TRENDING_DAYS} days') ${inMarket}
      GROUP BY oi.product_id
      UNION ALL
      SELECT p.id, 0, COUNT(*)
      FROM curated_list_items cli
      JOIN businesses b ON b.id = cli.business_id
      JOIN products p ON p.business_id = cli.business_id
      WHERE trim(cli.recommended_dish) <> '' AND trim(p.name) <> '' AND instr(lower(cli.recommended_dish), lower(p.name)) > 0 ${inMarket}
      GROUP BY p.id
    )
    SELECT product_id, SUM(orders) AS orders, SUM(picks) AS picks FROM signals
    GROUP BY product_id
    ORDER BY SUM(orders) + SUM(picks) * 5 DESC, product_id
    LIMIT ${TRENDING_SIGNALS}
  `, market ? [market, market] : [])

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

  const items = await rows(`
    WITH signals AS (
      SELECT CAST(json_extract(value, '$.productId') AS INTEGER) AS product_id,
        json_extract(value, '$.orders') AS orders, json_extract(value, '$.picks') AS picks
      FROM json_each(?)
    ), orderable AS (
      SELECT
        p.id, p.name AS dish_name, p.price AS price_cents,
        b.slug AS business_slug, b.name AS business_name, b.type AS business_type, b.cuisine, b.city, b.rating_average,
        COALESCE(m.currency, 'usd') AS currency,
        COALESCE(signals.orders, 0) AS order_mentions, COALESCE(signals.picks, 0) AS list_mentions,
        ROW_NUMBER() OVER (
          PARTITION BY b.id ORDER BY COALESCE(signals.orders, 0) + COALESCE(signals.picks, 0) * 5 DESC, p.id
        ) AS place_rank
      FROM businesses b
      JOIN products p ON p.business_id = b.id
      LEFT JOIN markets m ON m.id = b.market_id
      LEFT JOIN signals ON signals.product_id = p.id
      WHERE b.deleted_at IS NULL
        AND b.is_partner = 1
        AND COALESCE(julianday(b.orders_paused_until) > julianday('now'), 0) = 0
        AND COALESCE(p.is_available, 1) = 1
        ${market ? 'AND m.slug = ?' : ''}
    )
    SELECT * FROM orderable
    -- One dish a kitchen, so none dominates the rail.
    WHERE place_rank = 1
    ORDER BY order_mentions + list_mentions * 5 DESC, rating_average DESC, id
    LIMIT ?
  `, [JSON.stringify(signals), ...(market ? [market] : []), limit])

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

  if (customerIds.length > 0) {
    const placeholders = customerIds.map(() => '?').join(', ')
    const recentOrdered = await rows(`
      SELECT DISTINCT b.slug, b.name, b.type, b.cuisine, b.prep_time_minutes, MAX(o.id) AS last_order
      FROM orders o
      JOIN businesses b ON b.id = o.business_id
      WHERE o.customer_id IN (${placeholders}) AND b.deleted_at IS NULL AND b.is_partner = 1
      GROUP BY b.id
      ORDER BY last_order DESC
      LIMIT 10
    `, customerIds)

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
    const nearby = await rows(`
      SELECT b.slug, b.name, b.type, b.cuisine, b.prep_time_minutes
      FROM businesses b
      WHERE b.deleted_at IS NULL AND b.is_partner = 1
        AND b.latitude BETWEEN ? AND ?
        AND b.longitude BETWEEN ? AND ?
      ORDER BY b.rating_average DESC, b.rating_count DESC
      LIMIT 12
    `, [
      options.region.latitude - 0.3,
      options.region.latitude + 0.3,
      options.region.longitude - 0.35,
      options.region.longitude + 0.35,
    ])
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

  const countRows = await rows(`
    SELECT b.type, COUNT(*) AS cnt
    FROM businesses b
    WHERE b.deleted_at IS NULL
      AND b.latitude BETWEEN ? AND ?
      AND b.longitude BETWEEN ? AND ?
    GROUP BY b.type
  `, [
    options.region.latitude - 0.35,
    options.region.latitude + 0.35,
    options.region.longitude - 0.45,
    options.region.longitude + 0.45,
  ])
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

  return { orderAgain, dishesYoullLove, topCategories }
}
