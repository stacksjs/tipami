import { register, syncRoles } from '@stacksjs/auth'
import { log } from '@stacksjs/cli'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { ALL_BUSINESSES } from '../../../database/data/businesses'
import { FOLLOWS, LISTS, TASTERS, THREADS } from '../../../database/data/social'
import { operates, viewerFor } from '../../Actions/Account/access'
import { DEMO_PASSWORD } from '../../Actions/Account/surfaces'
import { dishPhotoFor } from '../../Actions/Business/imagery'
import { ensureProfile, updateProfile } from '../../Actions/Social/profile'
import { customerForBuyer } from '../../Actions/Visitor/identity'
import { GUARD } from '../../Permissions'
import { ACCOUNTS } from './accounts'
import { recomputeRating } from './reviews'

/**
 * The social layer: tasters with accounts and public profiles, their reviews
 * and photographs, their lists, who follows whom, and questions asked of the
 * community (database/data/social.ts). Runs after the accounts, because a
 * business answers through the account that runs it.
 *
 * Only newly registered fixture tasters take part in this batch.
 */
async function seedSocial(businessIds: Record<string, number>): Promise<{ tasters: number, reviews: number, lists: number, questions: number }> {
  const userIdByName = new Map<string, number>()
  let tasters = 0
  let reviews = 0
  let lists = 0
  let questions = 0

  for (const taster of TASTERS) {
    const existing = await db.selectFrom('users').where('email', '=', taster.email).select('id').executeTakeFirst()
    if (existing)
      continue
    await register({ name: taster.name, email: taster.email, password: DEMO_PASSWORD } as never)
    const user = await db.selectFrom('users').where('email', '=', taster.email).select('id').executeTakeFirstOrThrow()
    const userId = Number(user.id)
    await syncRoles(userId, ['customer'], GUARD)
    userIdByName.set(taster.name, userId)
    tasters += 1

    await ensureProfile(userId)
    await updateProfile(userId, { bio: taster.bio, city: taster.city, isPublic: true, showsSaved: taster.showsSaved === true })

    const customerId = await customerForBuyer(undefined, userId, taster.name)
    if (!customerId)
      continue

    for (const slug of taster.saved ?? []) {
      const businessId = businessIds[slug]
      if (!businessId)
        continue
      const saved = await db.selectFrom('favorites').where('business_id', '=', businessId).where('customer_id', '=', customerId).select(['id']).executeTakeFirst()
      if (!saved)
        await db.insertInto('favorites').values({ uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, note: '' } as never).executeTakeFirst()
    }

    for (const review of taster.reviews) {
      const businessId = businessIds[review.place]
      if (!businessId)
        continue
      const found = await db.selectFrom('business_reviews').where('business_id', '=', businessId).where('title', '=', review.title).select(['id']).executeTakeFirst()
      if (found)
        continue

      await db.unsafe(`
        INSERT INTO business_reviews (uuid, business_id, customer_id, rating, title, body, dishes, owner_response, helpful_count, is_published, tags, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 1, '[]', datetime('now', ?), datetime('now', ?))`,
      [crypto.randomUUID(), businessId, customerId, review.rating, review.title, review.body, review.dishes ?? '', `-${review.daysAgo} days`, `-${review.daysAgo} days`]).execute()
      const made = await db.selectFrom('business_reviews').where('business_id', '=', businessId).where('title', '=', review.title).select(['id']).executeTakeFirstOrThrow()

      const cuisine = ALL_BUSINESSES.find(entry => entry.slug === review.place)?.cuisine ?? ''
      for (const [position, dish] of (review.photos ?? []).entries()) {
        const photo = dishPhotoFor(dish, cuisine).photo
        if (!photo)
          continue
        await db.insertInto('review_photos').values({
          uuid: crypto.randomUUID(),
          business_review_id: Number(made.id),
          url: photo,
          alt: dish,
          position,
        } as never).executeTakeFirst()
      }

      reviews += 1
    }
  }

  for (const businessId of new Set(TASTERS.flatMap(taster => taster.reviews.map(review => businessIds[review.place])).filter(Boolean)))
    await recomputeRating(Number(businessId))

  for (const account of ACCOUNTS) {
    const user = await db.selectFrom('users').where('email', '=', account.email).select('id').executeTakeFirst()
    if (user)
      userIdByName.set(account.name, Number(user.id))
  }

  for (const list of LISTS) {
    const authorId = userIdByName.get(list.author)
    if (!authorId)
      continue
    const existing = await db.unsafe('SELECT id FROM curated_lists WHERE user_id = ? AND title = ? LIMIT 1', [authorId, list.title]).execute() as unknown as Array<{ id: number }>
    if (existing.length > 0)
      continue
    const slug = `${list.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)}-${crypto.randomUUID().slice(0, 6)}`
    await db.unsafe('INSERT INTO curated_lists (uuid, user_id, slug, title, description, city, is_public) VALUES (?, ?, ?, ?, ?, ?, 1)',
      [crypto.randomUUID(), authorId, slug, list.title, list.description, list.city]).execute()
    const [made] = await db.unsafe('SELECT id FROM curated_lists WHERE slug = ?', [slug]).execute() as unknown as Array<{ id: number }>
    for (const [position, item] of list.items.entries()) {
      const businessId = businessIds[item.place]
      if (businessId) {
        await db.unsafe('INSERT OR IGNORE INTO curated_list_items (curated_list_id, business_id, note, recommended_dish, position) VALUES (?, ?, ?, ?, ?)',
          [Number(made!.id), businessId, item.note, item.dish ?? '', position]).execute()
      }
    }
    lists += 1
  }

  for (const [follower, followed] of FOLLOWS) {
    const from = userIdByName.get(follower)
    const to = userIdByName.get(followed)
    if (from && to)
      await db.unsafe('INSERT OR IGNORE INTO taster_follows (follower_user_id, followed_user_id) VALUES (?, ?)', [from, to]).execute()
  }

  for (const thread of THREADS) {
    const businessId = businessIds[thread.place]
    const askerId = userIdByName.get(thread.asker)
    if (!businessId || !askerId)
      continue
    const existing = await db.unsafe('SELECT id FROM place_questions WHERE business_id = ? AND body = ? LIMIT 1', [businessId, thread.question]).execute() as unknown as Array<{ id: number }>
    if (existing.length > 0)
      continue
    await db.unsafe(`INSERT INTO place_questions (business_id, user_id, body, created_at, updated_at) VALUES (?, ?, ?, datetime('now', ?), datetime('now', ?))`,
      [businessId, askerId, thread.question, `-${thread.daysAgo} days`, `-${thread.daysAgo} days`]).execute()
    const [question] = await db.unsafe('SELECT id FROM place_questions WHERE business_id = ? AND body = ? LIMIT 1', [businessId, thread.question]).execute() as unknown as Array<{ id: number }>
    for (const [index, answer] of thread.answers.entries()) {
      const authorId = userIdByName.get(answer.author)
      if (!authorId)
        continue
      if (answer.business && !await operates(await viewerFor(authorId), thread.place, 'business.manage'))
        continue
      const ago = `-${Math.max(thread.daysAgo - index - 1, 0)} days`
      await db.unsafe(`INSERT INTO place_answers (place_question_id, user_id, body, from_business, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now', ?), datetime('now', ?))`,
        [Number(question!.id), authorId, answer.body, answer.business ? 1 : 0, ago, ago]).execute()
    }
    questions += 1
  }

  return { tasters, reviews, lists, questions }
}

export async function seedSocialBatch(): Promise<void> {
  await db.transaction(async () => {
    const batch = await db.selectFrom('demo_seed_batches').select('id').where('name', '=', 'community-v1').executeTakeFirst()
    if (batch)
      return

    const partners = new Map(ALL_BUSINESSES.filter(entry => entry.partner).map(entry => [entry.slug, entry.name]))
    const businesses = await db.selectFrom('businesses').select(['id', 'slug', 'name'])
      .where('is_partner', '=', 1).where('deleted_at', 'is', null).where('slug', 'in', [...partners.keys()]).execute()
    const businessIds = Object.fromEntries(businesses.filter(entry => partners.get(String(entry.slug)) === entry.name)
      .map(entry => [String(entry.slug), Number(entry.id)]))
    if (Object.keys(businessIds).length === 0)
      return
    const social = await seedSocial(businessIds)
    await db.insertInto('demo_seed_batches').values({ name: 'community-v1' }).execute()
    log.info(`Seeded ${social.tasters} tasters, ${social.reviews} of their reviews, ${social.lists} lists, ${social.questions} questions`)
  }, sqliteWriteOptions())
}
