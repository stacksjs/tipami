import { Buffer } from 'node:buffer'
import { describe, expect, test } from 'bun:test'
import { BUSINESS_PHOTO_LIMIT, listBusinessPhotos, readMediaPhoto, removeBusinessPhoto, uploadBusinessPhoto, uploadedBusinessPhotos, uploadReviewPhoto } from '../../app/Actions/Media/photos'
import { ownPhotoPath } from '../../app/Actions/Media/own-photo'
import { saveBusinessStory, storyFromRow } from '../../app/Actions/Merchant/story'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'

/** How many photos a gallery holds, taking one down, and whose photos a page may show. */

const database = refreshDatabase()

/** The smallest PNG there is: one transparent pixel. */
const pixel = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
/** Not a picture at all: decoding it would answer differently from a limit. */
const notAPicture = new Uint8Array([1, 2, 3])

function fillGallery(businessId: number, count: number, uploaded = true) {
  database.seed('business_photos', Array.from({ length: count }, (_, position) => ({
    uuid: crypto.randomUUID(), business_id: businessId, url: `/images/${position}.jpg`, alt: '', caption: '', position, storage_path: uploaded ? `media/businesses/${position}` : '',
  })))
}

describe('a place\'s gallery', () => {
  test('refuses one photo too many before it is decoded, counting only the kitchen\'s own', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'full-gallery', { is_partner: 1 })
    fillGallery(businessId, 3, false)
    fillGallery(businessId, BUSINESS_PHOTO_LIMIT - 1)
    expect((await uploadBusinessPhoto('full-gallery', pixel, {})).ok).toBe(true)

    const refused = await uploadBusinessPhoto('full-gallery', notAPicture, {})
    expect(refused).toMatchObject({ ok: false, status: 422 })
    expect((refused as { reason: string }).reason).toContain(String(BUSINESS_PHOTO_LIMIT))
  })

  test('refuses a dish from another menu before decoding', async () => {
    seedMarketAndBusiness(database, 'mine', { is_partner: 1 })
    const { businessId } = seedMarketAndBusiness(database, 'theirs', { is_partner: 1 })
    const [dish] = database.seed('products', [factory.product({ business_id: businessId })])
    const refused = await uploadBusinessPhoto('mine', notAPicture, { productId: dish })
    expect((refused as { reason: string }).reason).not.toContain('process')
    expect(refused.ok).toBe(false)
  })

  test('a removed photo is gone from the gallery, its dish and its address', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'tidy', { is_partner: 1 })
    seedMarketAndBusiness(database, 'other', { is_partner: 1 })
    const [dish] = database.seed('products', [factory.product({ business_id: businessId })])
    const uploaded = await uploadBusinessPhoto('tidy', pixel, { productId: dish })
    if (!uploaded.ok)
      throw new Error(uploaded.reason)
    const { uuid, url } = uploaded.photo
    expect((await saveBusinessStory('tidy', { ownerName: 'Pia', teamPhotoUrl: url })).ok).toBe(true)
    expect((await uploadedBusinessPhotos('tidy')).map(photo => photo.uuid)).toEqual([uuid])

    expect(await removeBusinessPhoto('other', uuid)).toEqual({ ok: false, status: 404 })
    expect((await readMediaPhoto('businesses', uuid)).ok).toBe(true)

    expect(await removeBusinessPhoto('tidy', uuid)).toEqual({ ok: true })
    expect(await listBusinessPhotos(businessId)).toEqual([])
    expect((await readMediaPhoto('businesses', uuid)).ok).toBe(false)
    assertDatabaseHas('products', { id: dish, image_url: null })
    assertDatabaseHas('businesses', { id: businessId, team_photo_url: '' })
    expect(await removeBusinessPhoto('tidy', uuid)).toEqual({ ok: false, status: 404 })
  })

  test('a photo that came with the listing is not the kitchen\'s to remove', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'listed', { is_partner: 1 })
    const uuid = crypto.randomUUID()
    database.seed('business_photos', [{ uuid, business_id: businessId, url: '/images/x.jpg', alt: '', caption: '', position: 0, storage_path: '' }])
    expect((await removeBusinessPhoto('listed', uuid)).ok).toBe(false)
    assertDatabaseCount('business_photos', 1)
  })
})

describe('photos on a review', () => {
  test('stop at five, even when several arrive at once', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'reviewed', { is_partner: 1 })
    const visitorToken = 'visitorphotolimit1234567'
    const customerId = await customerForVisitor(visitorToken, 'Foodie')
    const [reviewId] = database.seed('business_reviews', [{ uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, rating: 5, title: 'Good', body: 'Very good.', is_published: 1 }])
    const viewer = { visitorToken, userId: null }

    const results = await Promise.all(Array.from({ length: 7 }, () => uploadReviewPhoto(reviewId!, viewer, pixel, {})))
    expect(results.filter(result => result.ok)).toHaveLength(5)
    assertDatabaseCount('review_photos', 5)

    const refused = await uploadReviewPhoto(reviewId!, viewer, notAPicture, {})
    expect((refused as { reason: string }).reason).toContain('up to 5')
  })
})

describe('a photo on a page', () => {
  test('has to be one of ours', () => {
    const own = `/api/media/businesses/${crypto.randomUUID()}`
    expect(ownPhotoPath(own)).toBe(own)
    expect(ownPhotoPath(`https://tipami.org${own}`)).toBe(own)
    for (const theirs of ['https://evil.example/a.jpg', '//evil.example/images/a.jpg', 'https://tipami.org.evil.example/images/a.jpg', 'https://tipami.org@evil.example/images/a.jpg', 'javascript:alert(1)', '/api/orders/photos/1', '/images/../api/me', '/\\evil.example/a.jpg', '', null])
      expect(ownPhotoPath(theirs)).toBe('')
  })

  test('is refused when a merchant points it elsewhere, and hidden where one already is', async () => {
    seedMarketAndBusiness(database, 'pointed', { is_partner: 1 })
    expect(await saveBusinessStory('pointed', { ownerName: 'Pia', teamPhotoUrl: 'https://evil.example/pixel.gif' })).toMatchObject({ ok: false, status: 422 })
    expect(storyFromRow({ owner_name: 'Pia', team_photo_url: 'https://evil.example/pixel.gif' })?.teamPhotoUrl).toBe('')
  })
})
