import { db, sql } from '@stacksjs/database/runtime'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { schema } from '@stacksjs/validation'
import {
  profileCounts,
  profileCuisines,
  profileLists,
  profilePeople,
  profilePhotos,
  profileRatings,
  reserveHandle,
  savedPlaceRows,
} from '../../Queries/Social/profile'
import { marketplaceConfigDefaults } from '../../../config/marketplace'
import { visualFor } from '../Business/identity'
import { t } from '../Locale/translate'

/**
 * A person's public profile.
 *
 * Everything on it is something they already said in public: a review is on
 * the page of the place it is about, under their name, the moment it is
 * written. The profile gathers those in one place and adds the little a person
 * says about themselves. What was private stays private unless they open it:
 * saved places are shown only when `shows_saved` is on, and `is_public` off
 * closes the page to everyone but its owner.
 *
 * Only an account has one. Somebody who reviewed as a guest has a name on a
 * review and nothing to gather, so there is nothing to link to.
 */

export interface PersonMark {
  /** One or two letters, used whenever a person has no portrait avatar. */
  initials: string
  /** 0-359, derived from the name, so a person is the same colour everywhere. */
  hue: number
  /** Local editorial portrait for seeded local tasters, or empty string for initials fallback. */
  avatar: string
}

const DEMO_AVATARS: Record<string, string> = {
  'maya okafor': '/images/avatars/maya-okafor.webp',
  'daniel reyes': '/images/avatars/daniel-reyes.webp',
  'priya natarajan': '/images/avatars/priya-natarajan.webp',
  'sam whitlock': '/images/avatars/sam-whitlock.webp',
}

const ALLOWED_DIETARY_TAGS: readonly string[] = marketplaceConfigDefaults.taxonomies.dietaryTags.map(o => o.value)
const ALLOWED_ALLERGENS: readonly string[] = marketplaceConfigDefaults.taxonomies.allergens.map(o => o.value)
const ALLOWED_FAVORITE_CUISINES: readonly string[] = marketplaceConfigDefaults.taxonomies.favoriteCuisines.map(o => o.value)

export interface ProfileRow {
  userId: number
  handle: string
  bio: string
  city: string
  isPublic: boolean
  showsSaved: boolean
  dietaryTags: string[]
  allergenExclusions: string[]
  favoriteCuisines: string[]
  createdAt: string | null
}

export interface ProfilePlace {
  slug: string
  name: string
  city: string
  cuisine: string
  type: string
  ratingAverage: number
  ratingCount: number
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

export interface PublicProfile extends PersonMark {
  handle: string
  name: string
  bio: string
  city: string
  joinedAt: string | null
  isPublic: boolean
  showsSaved: boolean
  dietaryTags: string[]
  allergenExclusions: string[]
  favoriteCuisines: string[]
  /** The viewer is looking at their own page. */
  isMe: boolean
  isFollowing: boolean
  counts: { reviews: number, photos: number, followers: number, following: number, lists: number, checkins: number }
  /** How many of their reviews gave five stars, then four, down to one. */
  ratings: [number, number, number, number, number]
  topCuisines: Array<{ name: string, count: number }>
  lists: Array<{
    slug: string
    title: string
    city: string
    itemCount: number
    coverPhoto: string
    coverHue: number
    coverHueEnd: number
  }>
  /** Empty unless the owner chose to show them. */
  saved: ProfilePlace[]
  /** The most recent photographs from their reviews, with the place each was taken at. */
  photos: Array<{ url: string, alt: string, placeSlug: string, placeName: string }>
  /** A few of the people they follow and who follow them, with public profiles only. */
  following: ProfilePerson[]
  followers: ProfilePerson[]
}

export interface ProfilePerson extends PersonMark {
  name: string
  handle: string
}

const BIO_LIMIT = 280
const CITY_LIMIT = 80

/** Initials and a colour from a name, the same pair a review's author carries. */
export function personMark(name: string): PersonMark {
  let hash = 5381

  for (let index = 0; index < name.length; index++)
    hash = ((hash << 5) + hash + name.charCodeAt(index)) >>> 0

  const words = name.split(/\s+/).filter(Boolean)
  const initials = words.length > 1
    ? `${words[0]![0]}${words[1]![0]}`.toUpperCase()
    : name.slice(0, 2).toUpperCase()

  const avatar = DEMO_AVATARS[name.trim().toLowerCase()] ?? ''

  return { hue: hash % 360, initials: initials || '??', avatar }
}

function handleBase(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'guest'
}

function parseTagList(raw: unknown, allowlist: readonly string[]): string[] {
  const allowed = new Set(allowlist)
  let list: unknown[] = []
  if (Array.isArray(raw)) {
    list = raw
  }
  else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        list = parsed
    }
    catch {}
  }
  return [...new Set(list.map(v => String(v).trim().toLowerCase()).filter(v => allowed.has(v)))]
}

function toProfile(row: Record<string, unknown>): ProfileRow {
  return {
    userId: Number(row.user_id),
    handle: String(row.handle),
    bio: String(row.bio ?? ''),
    city: String(row.city ?? ''),
    isPublic: Number(row.is_public) === 1,
    showsSaved: Number(row.shows_saved) === 1,
    dietaryTags: parseTagList(row.dietary_tags, ALLOWED_DIETARY_TAGS),
    allergenExclusions: parseTagList(row.allergen_exclusions, ALLOWED_ALLERGENS),
    favoriteCuisines: parseTagList(row.favorite_cuisines, ALLOWED_FAVORITE_CUISINES),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

/**
 * The profile of an account, made if it has none yet.
 *
 * The handle is the name with a few characters of the account's own uuid, so
 * two people called Sam Lee get two addresses and neither is a number that can
 * be counted up from.
 */
export async function ensureProfile(userId: number): Promise<ProfileRow | null> {
  if (!userId)
    return null

  const existing = await db.selectFrom('profiles').selectAll().where('user_id', '=', userId).executeTakeFirst()
  if (existing)
    return toProfile(existing)

  const user = await db.selectFrom('users').select(['id', 'name', 'uuid']).where('id', '=', userId).executeTakeFirst()
  if (!user)
    return null

  const salt = String(user.uuid ?? crypto.randomUUID()).replace(/[^a-z0-9]/gi, '').toLowerCase()
  const base = handleBase(String(user.name ?? ''))

  // Six characters of the uuid, then more of it on the rare collision.
  for (const length of [6, 10, 16]) {
    await reserveHandle(userId, `${base}-${salt.slice(0, length)}`)
    const made = await db.selectFrom('profiles').selectAll().where('user_id', '=', userId).executeTakeFirst()
    if (made)
      return toProfile(made)
  }

  return null
}

/**
 * Handles for a set of accounts, creating the ones that are missing. Private
 * profiles are left out. One query reads the profiles that exist; only an
 * account that has never had one costs more, once.
 */
export async function publicHandles(userIds: number[]): Promise<Map<number, string>> {
  const wanted = [...new Set(userIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
  const handles = new Map<number, string>()
  if (wanted.length === 0)
    return handles

  const existing = await db.selectFrom('profiles').select(['user_id', 'handle', 'is_public']).where('user_id', 'in', wanted).execute()
  const found = new Set<number>()
  for (const row of existing) {
    found.add(Number(row.user_id))
    if (Number(row.is_public) === 1)
      handles.set(Number(row.user_id), String(row.handle))
  }

  for (const userId of wanted.filter(id => !found.has(id))) {
    const profile = await ensureProfile(userId)
    if (profile?.isPublic)
      handles.set(userId, profile.handle)
  }

  return handles
}

export async function updateProfile(
  userId: number,
  input: { bio?: unknown, city?: unknown, isPublic?: unknown, showsSaved?: unknown, dietaryTags?: unknown, allergenExclusions?: unknown, favoriteCuisines?: unknown },
): Promise<{ ok: true, profile: ProfileRow } | { ok: false, reason: string }> {
  const profile = await ensureProfile(userId)
  if (!profile)
    return { ok: false, reason: t('common.sign_in_first') }

  const checked = await validateActionPayload(
    {
      ...(input.bio !== undefined && { bio: String(input.bio ?? '') }),
      ...(input.city !== undefined && { city: String(input.city ?? '') }),
    },
    {
      bio: { rule: schema.string(), validator: `trimmed-text:0,${BIO_LIMIT}` },
      city: { rule: schema.string(), validator: `trimmed-text:0,${CITY_LIMIT}` },
    },
  )

  if (!checked.valid) {
    if (checked.errors.bio)
      return { ok: false, reason: t('refusals.bio_long', { count: BIO_LIMIT }) }
    return { ok: false, reason: t('refusals.city_long', { count: CITY_LIMIT }) }
  }

  const bio = input.bio === undefined ? profile.bio : String(checked.validated.bio ?? '')
  const city = input.city === undefined ? profile.city : String(checked.validated.city ?? '')

  const changes = {
    ...(input.bio !== undefined && { bio }),
    ...(input.city !== undefined && { city }),
    ...(input.isPublic !== undefined && { is_public: input.isPublic ? 1 : 0 }),
    ...(input.showsSaved !== undefined && { shows_saved: input.showsSaved ? 1 : 0 }),
    ...(input.dietaryTags !== undefined && { dietary_tags: JSON.stringify(parseTagList(input.dietaryTags, ALLOWED_DIETARY_TAGS)) }),
    ...(input.allergenExclusions !== undefined && { allergen_exclusions: JSON.stringify(parseTagList(input.allergenExclusions, ALLOWED_ALLERGENS)) }),
    ...(input.favoriteCuisines !== undefined && { favorite_cuisines: JSON.stringify(parseTagList(input.favoriteCuisines, ALLOWED_FAVORITE_CUISINES)) }),
  }
  const saved = await db.updateTable('profiles')
    .set({ ...changes, updated_at: sql`CURRENT_TIMESTAMP` })
    .where('user_id', '=', userId)
    .returningAll().executeTakeFirst()
  return saved ? { ok: true, profile: toProfile(saved) } : { ok: false, reason: t('common.sign_in_first') }
}

/** The account behind a handle, whatever its visibility. For the follow routes, which check that themselves. */
export async function profileByHandle(handle: string): Promise<ProfileRow | null> {
  const row = await db.selectFrom('profiles').selectAll()
    .where('handle', '=', String(handle ?? '').toLowerCase()).executeTakeFirst()
  return row ? toProfile(row) : null
}

/**
 * A profile as somebody else sees it.
 *
 * Null when there is none, and null when it is private and the viewer is not
 * its owner: a closed page and a missing one look the same from outside.
 */
export async function publicProfile(handle: string, viewerUserId: number | null): Promise<PublicProfile | null> {
  const profile = await profileByHandle(handle)
  if (!profile)
    return null

  const isMe = viewerUserId != null && Number(viewerUserId) === profile.userId
  if (!profile.isPublic && !isMe)
    return null

  const user = await db.selectFrom('users').select(['name', 'created_at']).where('id', '=', profile.userId).executeTakeFirst()
  if (!user)
    return null

  const name = String(user.name ?? '')
  const [ratingRows, counts, listRows, cuisineRows] = await Promise.all([
    profileRatings(profile.userId),
    profileCounts(profile.userId, isMe ? null : viewerUserId),
    profileLists(profile.userId),
    profileCuisines(profile.userId),
  ])
  const { photos, followers, following, followingThem, checkinCount } = counts

  const cuisineCounts = new Map<string, number>()
  for (const row of cuisineRows) {
    const primary = String(row.cuisine ?? '').split(',')[0]?.trim()
    if (!primary)
      continue
    cuisineCounts.set(primary, (cuisineCounts.get(primary) ?? 0) + Number(row.n ?? 0))
  }
  const topCuisines = [...cuisineCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([cuisineName, n]) => ({ name: cuisineName, count: n }))

  const ratings: [number, number, number, number, number] = [0, 0, 0, 0, 0]
  let reviews = 0
  for (const row of ratingRows) {
    const stars = Math.round(Number(row.rating))
    const n = Number(row.n ?? 0)
    reviews += n
    if (stars >= 1 && stars <= 5)
      ratings[5 - stars] = n
  }

  const saved = profile.showsSaved ? await savedPlaces(profile.userId) : []

  const [photoRows, followingRows, followerRows] = await Promise.all([
    profilePhotos(profile.userId),
    profilePeople(profile.userId, 'following'),
    profilePeople(profile.userId, 'followers'),
  ])
  const peopleHandles = await publicHandles([...followingRows, ...followerRows].map(row => Number(row.id)))
  const people = (list: Array<Record<string, unknown>>): ProfilePerson[] => list
    .filter(row => peopleHandles.has(Number(row.id)))
    .map(row => ({ name: String(row.name ?? ''), handle: peopleHandles.get(Number(row.id))!, ...personMark(String(row.name ?? '')) }))

  return {
    handle: profile.handle,
    name,
    ...personMark(name),
    bio: profile.bio,
    city: profile.city,
    joinedAt: user.created_at ? String(user.created_at) : profile.createdAt,
    isPublic: profile.isPublic,
    showsSaved: profile.showsSaved,
    dietaryTags: isMe ? profile.dietaryTags : [],
    allergenExclusions: isMe ? profile.allergenExclusions : [],
    favoriteCuisines: isMe ? profile.favoriteCuisines : [],
    isMe,
    isFollowing: followingThem > 0,
    counts: { reviews, photos, followers, following, lists: listRows.length, checkins: checkinCount },
    ratings,
    topCuisines,
    lists: listRows.map((row) => {
      const visual = visualFor({
        slug: row.first_slug || row.slug,
        name: row.first_name || row.title,
        cuisine: row.first_cuisine || '',
      })
      return {
        slug: String(row.slug),
        title: String(row.title),
        city: String(row.city ?? ''),
        itemCount: Number(row.item_count ?? 0),
        coverPhoto: visual.photo,
        coverHue: visual.hue,
        coverHueEnd: visual.hueEnd,
      }
    }),
    saved,
    photos: photoRows.map(row => ({
      url: String(row.url),
      alt: String(row.alt ?? ''),
      placeSlug: String(row.slug),
      placeName: String(row.business_name),
    })),
    following: people(followingRows),
    followers: people(followerRows),
  }
}

async function savedPlaces(userId: number): Promise<ProfilePlace[]> {
  const saved = await savedPlaceRows(userId)

  return saved.map((row) => {
    const visual = visualFor({ name: row.name, slug: row.slug, type: row.type, cuisine: row.cuisine })
    return {
      slug: String(row.slug),
      name: String(row.name),
      city: String(row.city ?? ''),
      cuisine: String(row.cuisine ?? ''),
      type: String(row.type ?? ''),
      ratingAverage: Number(row.rating_average ?? 0),
      ratingCount: Number(row.rating_count ?? 0),
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
    }
  })
}
