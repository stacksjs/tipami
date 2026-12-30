import { db, sql, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { Storage } from '@stacksjs/storage'
import { PhotoRefused, preparePhoto } from '../Order/photos'
import { t } from '../Locale/translate'
import { customerIdsForBuyer } from '../Visitor/identity'

/**
 * Real merchant and diner photography pipeline.
 *
 * Replaces stock photography with authentic uploaded restaurant hero shots,
 * gallery photos, dish photos, and verified diner review photos. Every image
 * is decoded, EXIF-stripped, resized, and re-encoded to clean JPEG via
 * `ts-images` (`preparePhoto`) and stored safely via `@stacksjs/storage`.
 */

export interface MediaPhotoRecord {
  id: number
  uuid: string
  url: string
  caption: string
  alt: string
  position: number
  productId: number | null
  width: number
  height: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function mediaKey(kind: 'businesses' | 'reviews', uuid: string): string {
  return `media/${kind}/${uuid}.jpg`
}

/** Uploads a place's gallery holds. One more has to replace something. */
export const BUSINESS_PHOTO_LIMIT = 60
const REVIEW_PHOTO_LIMIT = 5
const tooManyReviewPhotos = `You can attach up to ${REVIEW_PHOTO_LIMIT} photos per review.`

/** Uploads only: pictures that came with the listing are not the kitchen's to count. */
async function uploadedPhotoCount(businessId: number): Promise<number> {
  return db.selectFrom('business_photos').where('business_id', '=', businessId)
    .whereNotNull('storage_path').where('storage_path', '!=', '').count()
}

/**
 * Take one of a place's uploads down: the picture, its file, and every spot
 * that shows it (a dish, the team, a rescue bag).
 */
export async function removeBusinessPhoto(businessSlug: string, uuid: string): Promise<{ ok: true } | { ok: false, status: 404 }> {
  if (!UUID_RE.test(uuid))
    return { ok: false, status: 404 }
  const removed = await db.transaction(async () => {
    const photo = await businessUploads(businessSlug).where('business_photos.uuid', '=', uuid)
      .select(['business_photos.id', 'business_photos.url', 'business_photos.storage_path', 'business_photos.business_id'])
      .executeTakeFirst() as { id: number, url: string, storage_path: string, business_id: number } | undefined
    if (!photo)
      return null
    await db.updateTable('products').set({ image_url: null })
      .where('business_id', '=', photo.business_id).where('image_url', '=', photo.url).execute()
    await db.updateTable('businesses').set({ team_photo_url: '' })
      .where('id', '=', photo.business_id).where('team_photo_url', '=', photo.url).execute()
    await db.updateTable('surplus_bags').set({ photo_url: '' })
      .where('business_id', '=', photo.business_id).where('photo_url', '=', photo.url).execute()
    await db.deleteFrom('business_photos').where('id', '=', Number(photo.id)).execute()
    return photo
  }, sqliteWriteOptions())
  if (!removed)
    return { ok: false, status: 404 }
  // The row is gone, so nobody can open the file any more; a leftover is only disk space.
  await Storage.delete(removed.storage_path).catch(() => {})
  return { ok: true }
}

export async function uploadBusinessPhoto(
  businessSlug: string,
  bytes: Uint8Array,
  meta: { caption?: string, alt?: string, credit?: string, productId?: number | null, isHero?: boolean } = {},
): Promise<{ ok: true, photo: MediaPhotoRecord } | { ok: false, status: 404 | 413 | 415 | 422, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: t('refusals.business_not_found') }

  // What costs nothing to refuse is refused before the picture is decoded.
  if (await uploadedPhotoCount(Number(biz.id)) >= BUSINESS_PHOTO_LIMIT)
    return { ok: false, status: 422, reason: t('merchant_growth.photo_limit', { count: BUSINESS_PHOTO_LIMIT }) }

  let productId: number | null = null
  if (meta.productId) {
    const product = await db.selectFrom('products')
      .where('id', '=', Number(meta.productId))
      .where('business_id', '=', Number(biz.id))
      .select(['id'])
      .executeTakeFirst()
    if (!product)
      return { ok: false, status: 404, reason: t('refusals.photo_item_missing') }
    productId = Number(meta.productId)
  }

  let prepared
  try {
    prepared = await preparePhoto(bytes)
  }
  catch (err) {
    if (err instanceof PhotoRefused)
      return { ok: false, status: err.status, reason: err.message }
    return { ok: false, status: 422, reason: t('refusals.photo_unreadable') }
  }

  const uuid = crypto.randomUUID()
  const key = mediaKey('businesses', uuid)
  const url = `/api/media/businesses/${uuid}`

  await Storage.put(key, prepared.bytes)

  const record = await db.transaction(async () => {
    const existing = await db.selectFrom('business_photos')
      .where('business_id', '=', Number(biz.id))
      .select(['id', 'position'])
      .execute() as unknown as Array<{ id: number, position: number }>

    const position = meta.isHero
      ? 0
      : existing.reduce((max, row) => Math.max(max, Number(row.position ?? 0)), 0) + 1

    if (meta.isHero && existing.length > 0) {
      await db.updateTable('business_photos').set({ position: sql`position + 1` })
        .where('business_id', '=', Number(biz.id)).execute()
    }

    const inserted = await db.insertInto('business_photos').values({
      uuid,
      business_id: Number(biz.id),
      url,
      caption: String(meta.caption ?? '').trim().slice(0, 240),
      credit: String(meta.credit ?? biz.name).trim().slice(0, 120),
      alt: String(meta.alt ?? meta.caption ?? biz.name).trim().slice(0, 200),
      position,
      product_id: productId,
      storage_path: key,
      width: prepared.width,
      height: prepared.height,
    } as never).returning(['id']).executeTakeFirst() as { id: number }

    if (productId) {
      await db.updateTable('products')
        .set({ image_url: url } as never)
        .where('id', '=', productId)
        .execute()
    }

    return {
      id: Number(inserted.id),
      uuid,
      url,
      caption: String(meta.caption ?? '').trim().slice(0, 240),
      alt: String(meta.alt ?? meta.caption ?? biz.name).trim().slice(0, 200),
      position,
      productId,
      width: prepared.width,
      height: prepared.height,
    }
  }, sqliteWriteOptions())

  return { ok: true, photo: record }
}

export async function uploadReviewPhoto(
  reviewId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  bytes: Uint8Array,
  meta: { alt?: string, productId?: number | null } = {},
): Promise<{ ok: true, photo: MediaPhotoRecord } | { ok: false, status: 403 | 404 | 413 | 415 | 422, reason: string }> {
  const review = await db.selectFrom('business_reviews')
    .where('id', '=', reviewId)
    .select(['id', 'customer_id', 'business_id'])
    .executeTakeFirst() as { id: number, customer_id: number | null, business_id: number } | undefined
  if (!review)
    return { ok: false, status: 404, reason: t('refusals.review_not_found') }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!review.customer_id || !customerIds.includes(Number(review.customer_id)))
    return { ok: false, status: 403, reason: t('refusals.photo_author_only') }

  const existingCount = await db.selectFrom('review_photos')
    .where('business_review_id', '=', reviewId)
    .select(['id'])
    .execute()
  if (existingCount.length >= REVIEW_PHOTO_LIMIT)
    return { ok: false, status: 422, reason: tooManyReviewPhotos }

  let verifiedProductId: number | null = null
  if (meta.productId && Number(meta.productId) > 0) {
    const reviewRow = await db.selectFrom('business_reviews')
      .where('id', '=', reviewId)
      .select(['business_id'])
      .executeTakeFirst() as { business_id?: number } | undefined
    const product = reviewRow
      ? await db.selectFrom('products')
          .where('id', '=', Number(meta.productId))
          .where('business_id', '=', Number(reviewRow.business_id))
          .select(['id'])
          .executeTakeFirst()
      : undefined
    if (!product)
      return { ok: false, status: 422, reason: t('refusals.photo_other_dish') }
    verifiedProductId = Number(meta.productId)
  }

  let prepared
  try {
    prepared = await preparePhoto(bytes)
  }
  catch (err) {
    if (err instanceof PhotoRefused)
      return { ok: false, status: err.status, reason: err.message }
    return { ok: false, status: 422, reason: t('refusals.photo_unreadable') }
  }

  const uuid = crypto.randomUUID()
  const key = mediaKey('reviews', uuid)
  const url = `/api/media/reviews/${uuid}`

  await Storage.put(key, prepared.bytes)

  const record = await db.transaction(async () => {
    const existing = await db.selectFrom('review_photos')
      .where('business_review_id', '=', reviewId)
      .select(['position'])
      .execute() as unknown as Array<{ position: number }>
    // Several uploads at once all passed the first count.
    if (existing.length >= REVIEW_PHOTO_LIMIT)
      return null
    const position = existing.reduce((max, row) => Math.max(max, Number(row.position ?? 0)), 0) + 1

    const inserted = await db.insertInto('review_photos').values({
      uuid,
      business_review_id: reviewId,
      url,
      alt: String(meta.alt ?? 'Diner photo').trim().slice(0, 200),
      position,
      product_id: verifiedProductId,
      storage_path: key,
      width: prepared.width,
      height: prepared.height,
    } as never).returning(['id']).executeTakeFirst() as { id: number }

    return {
      id: Number(inserted.id),
      uuid,
      url,
      caption: '',
      alt: String(meta.alt ?? 'Diner photo').trim().slice(0, 200),
      position,
      productId: verifiedProductId,
      width: prepared.width,
      height: prepared.height,
    }
  }, sqliteWriteOptions())

  if (!record) {
    await Storage.delete(key).catch(() => {})
    return { ok: false, status: 422, reason: tooManyReviewPhotos }
  }

  return { ok: true, photo: record }
}

function businessUploads(slug: string) {
  return db.selectFrom('business_photos')
    .innerJoin('businesses', 'businesses.id', '=', 'business_photos.business_id')
    .where('businesses.slug', '=', slug).whereNull('businesses.deleted_at')
    .whereNotNull('business_photos.storage_path').where('business_photos.storage_path', '!=', '')
}

/** What a kitchen can take down itself: its own uploads, newest first. */
export async function uploadedBusinessPhotos(businessSlug: string): Promise<Array<{ uuid: string, url: string, caption: string }>> {
  const rows = await businessUploads(businessSlug)
    .select(['business_photos.uuid', 'business_photos.url', 'business_photos.caption'])
    .orderBy('business_photos.id', 'desc').execute() as Array<{ uuid: string, url: string, caption: string | null }>
  return rows.map(row => ({ ...row, caption: row.caption ?? '' }))
}

export async function listBusinessPhotos(businessId: number): Promise<MediaPhotoRecord[]> {
  const rows = await db.selectFrom('business_photos')
    .where('business_id', '=', businessId)
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  return rows.map(row => ({
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    url: String(row.url),
    caption: String(row.caption ?? ''),
    alt: String(row.alt ?? ''),
    position: Number(row.position ?? 0),
    productId: row.product_id == null ? null : Number(row.product_id),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
  }))
}

export async function readMediaPhoto(
  kind: 'businesses' | 'reviews',
  uuid: string,
): Promise<{ ok: true, bytes: Uint8Array, mime: 'image/jpeg' } | { ok: false, status: 404 }> {
  if (!UUID_RE.test(uuid))
    return { ok: false, status: 404 }

  const photo = kind === 'reviews'
    ? await db.selectFrom('review_photos')
        .innerJoin('business_reviews', 'business_reviews.id', '=', 'review_photos.business_review_id')
        .innerJoin('businesses', 'businesses.id', '=', 'business_reviews.business_id')
        .where('review_photos.uuid', '=', uuid).where('business_reviews.is_published', '=', 1)
        .whereNull('business_reviews.deleted_at').whereNull('businesses.deleted_at')
        .select(['review_photos.storage_path']).executeTakeFirst()
    : await db.selectFrom('business_photos')
        .innerJoin('businesses', 'businesses.id', '=', 'business_photos.business_id')
        .where('business_photos.uuid', '=', uuid).whereNull('businesses.deleted_at')
        .select(['business_photos.storage_path']).executeTakeFirst()
  if (!photo)
    return { ok: false, status: 404 }
  const storagePath = photo.storage_path
  const key = storagePath ? String(storagePath) : mediaKey(kind, uuid)
  try {
    const content = await Storage.disk().readToUint8Array(key)
    return { ok: true, bytes: content, mime: 'image/jpeg' }
  }
  catch {
    return { ok: false, status: 404 }
  }
}
