import { db } from '@stacksjs/database'
import { REVIEWS } from '../../../database/data/reviews'

/**
 * Reviews, and only ever against a partner.
 *
 * Seeding an invented review onto a real restaurant would be putting words in
 * a stranger's mouth on a public page, so the data file has none and this loop
 * would skip them anyway.
 */
export async function seedReviews(businessIds: Record<string, number>): Promise<number> {
  let count = 0

  for (const [slug, reviews] of Object.entries(REVIEWS)) {
    const businessId = businessIds[slug]
    if (!businessId)
      continue

    for (const review of reviews) {
      const existing = await db.selectFrom('business_reviews')
        .where('business_id', '=', businessId)
        .where('title', '=', review.title)
        .select(['id'])
        .executeTakeFirst() as { id: number } | undefined

      if (existing)
        continue

      await db.insertInto('business_reviews').values({
        uuid: crypto.randomUUID(),
        business_id: businessId,
        customer_id: await reviewerId(review.author),
        rating: review.rating,
        title: review.title,
        body: review.body,
        dishes: review.dishes ?? '',
        owner_response: review.ownerResponse ?? '',
        owner_responded_at: review.ownerResponse ? new Date().toISOString() : null,
        helpful_count: review.helpful ?? 0,
        is_published: 1,
        visited_at: null,
      } as never).executeTakeFirst()

      count += 1
    }

    await recomputeRating(businessId)
  }

  return count
}

/**
 * Rating aggregates live on the business.
 *
 * A list of thirty places would otherwise run thirty aggregate queries per
 * page, and the map wants them for every pin in view.
 */
export async function recomputeRating(businessId: number): Promise<void> {
  const rows = await db.selectFrom('business_reviews')
    .where('business_id', '=', businessId)
    .where('is_published', '=', 1)
    .select(['rating'])
    .execute() as Array<{ rating: number }>

  if (rows.length === 0)
    return

  const total = rows.reduce((sum, row) => sum + Number(row.rating), 0)

  await db.updateTable('businesses')
    .set({
      rating_average: Math.round((total / rows.length) * 10) / 10,
      rating_count: rows.length,
    } as never)
    .where('id', '=', businessId)
    .execute()
}

/**
 * The customer row behind a seeded reviewer.
 *
 * Invented people, on the same reserved `.invalid` domain the visitor
 * identities use, so the operations page's "no real contact details" guard
 * still passes over them. Reused by name, so one person reviewing two places
 * is one person.
 */
export async function reviewerId(name: string): Promise<number | null> {
  const email = `seed-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}@demo.tipami.invalid`

  const existing = await db.selectFrom('customers')
    .where('email', '=', email)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (existing)
    return Number(existing.id)

  await db.insertInto('customers').values({
    uuid: crypto.randomUUID(),
    name,
    email,
    phone: '',
    status: 'Active',
    avatar: '',
    total_spent: 0,
  } as never).executeTakeFirst()

  const created = await db.selectFrom('customers')
    .where('email', '=', email)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  return created ? Number(created.id) : null
}
