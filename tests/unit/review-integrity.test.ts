import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { reviewsFor, voteOnReview } from '../../app/Actions/Review/write'
import { customerForBuyer } from '../../app/Actions/Visitor/identity'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

function seedReview() {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({ slug: 'vote-kitchen', market_id: marketId, is_partner: 1 })])
  const [authorId] = database.seed('customers', [{
    uuid: crypto.randomUUID(), name: 'Review Author', email: 'review-author@example.invalid', phone: '', total_spent: 0, last_order: '', status: 'Active', avatar: '',
  }])
  const [reviewId] = database.seed('business_reviews', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: authorId, rating: 4, title: 'Good',
    body: 'A perfectly good lunch with friendly staff.', dishes: '', owner_response: '', helpful_count: 0, is_published: 1,
  }])
  return { businessId, reviewId }
}

test('review search treats wildcard characters literally and keeps held reviews private', async () => {
  const { businessId } = seedReview()
  const visitor = 'heldreviewauthorfixture01'
  const customerId = await customerForBuyer(visitor)
  const [held] = database.seed('business_reviews', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, rating: 5, title: "Chef's 100%_special",
    body: 'A changing menu.', is_published: 0, held_at: '2026-12-01 12:00:00',
  }])
  const search = { query: '%_s', sort: 'highest', perPage: 1 }
  expect((await reviewsFor(businessId, visitor, null, search)).data).toMatchObject([{ id: held, mine: true, held: true }])
  expect((await reviewsFor(businessId, undefined, null, search)).data).toEqual([])
  expect((await reviewsFor(businessId, visitor, null, { query: "Chef's" })).data).toHaveLength(1)
})

describe('helpful votes', () => {
  test('one person counts once, however fast they press', async () => {
    const { reviewId } = seedReview()
    const reader = 'helpfulvotereaderfixture01'

    const presses = await Promise.all([voteOnReview(reviewId, reader), voteOnReview(reviewId, reader), voteOnReview(reviewId, reader)])
    // Taken one after the other: on, off, on.
    expect(presses.map(press => press.voted)).toEqual([true, false, true])
    assertDatabaseCount('review_votes', 1)
    assertDatabaseHas('business_reviews', { id: reviewId, helpful_count: 1 })

    expect(await voteOnReview(reviewId, 'helpfulvotereaderfixture02')).toMatchObject({ ok: true, voted: true, helpfulCount: 2 })
    assertDatabaseHas('business_reviews', { id: reviewId, helpful_count: 2 })
  })

  test('the database refuses a second vote by the same person on the same review', () => {
    const { reviewId } = seedReview()
    const [voterId] = database.seed('customers', [{
      uuid: crypto.randomUUID(), name: 'Voter', email: 'voter@example.invalid', phone: '', total_spent: 0, last_order: '', status: 'Active', avatar: '',
    }])
    const vote = { business_review_id: reviewId, customer_id: voterId, helpful: 1 }
    database.seed('review_votes', [{ uuid: crypto.randomUUID(), ...vote }])
    expect(() => database.seed('review_votes', [{ uuid: crypto.randomUUID(), ...vote }])).toThrow(/UNIQUE/)
  })

  test('the migration keeps each person\'s first vote and corrects the totals it changed', () => {
    const { businessId, reviewId } = seedReview()
    const [otherReview] = database.seed('business_reviews', [{
      uuid: crypto.randomUUID(), business_id: businessId,
      rating: 5, title: 'Seeded', body: 'A review whose count came with the seed data.', dishes: '', owner_response: '', helpful_count: 7, is_published: 1,
    }])
    const voters = database.seed('customers', [1, 2].map(index => ({
      uuid: crypto.randomUUID(), name: `Voter ${index}`, email: `dupe-voter-${index}@example.invalid`, phone: '', total_spent: 0, last_order: '', status: 'Active', avatar: '',
    })))
    const connection = database.connection()
    connection.exec('DROP INDEX review_votes_review_customer_unique')
    const [kept] = database.seed('review_votes', [
      { uuid: crypto.randomUUID(), business_review_id: reviewId, customer_id: voters[0], helpful: 1 },
      { uuid: crypto.randomUUID(), business_review_id: reviewId, customer_id: voters[0], helpful: 1 },
      { uuid: crypto.randomUUID(), business_review_id: reviewId, customer_id: voters[0], helpful: 1 },
      { uuid: crypto.randomUUID(), business_review_id: reviewId, customer_id: voters[1], helpful: 1 },
    ])
    connection.query('UPDATE business_reviews SET helpful_count = 4 WHERE id = ?').run(reviewId)

    const migrations = join(process.cwd(), 'database/migrations')
    connection.exec(readFileSync(join(migrations, '1797760411970-dedupe-review-votes.sql'), 'utf8'))
    connection.exec(readFileSync(join(migrations, '1797760411971-create-review_votes_review_customer_unique-index-in-review_votes.sql'), 'utf8'))

    assertDatabaseCount('review_votes', 2)
    assertDatabaseHas('review_votes', { id: kept, customer_id: voters[0] })
    assertDatabaseHas('business_reviews', { id: reviewId, helpful_count: 2 })
    // A review without duplicates keeps the count it had.
    assertDatabaseHas('business_reviews', { id: otherReview, helpful_count: 7 })
  })
})
