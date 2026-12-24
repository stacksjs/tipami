import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
 * A refusal is shown to the person who was refused, so it is said in their
 * language: `reason: t('refusals.…')`, never a sentence written in English.
 */
const root = join(import.meta.dir, '../..')
const SPOKEN_TO_PEOPLE = [
  'Order/group-split', 'Order/group', 'Order/issues', 'Order/reorder', 'Order/merchant-messages',
  'Social/checkins', 'Social/community', 'Social/lists', 'Social/profile', 'Csa/membership',
  'Business/surplus', 'Review/order-rating', 'Review/moderation', 'Review/write',
  'Media/dish-photo-rewards', 'Media/photos', 'Dine/waitlist', 'Favorite/favorites',
  'Customer/addresses', 'Subscriber/subscribe', 'Payment/native-wallet', 'Merchant/story',
]

/** Said on the operator's desk only, which is in English. */
const OPERATOR_ONLY = new Set([
  'Choose a valid decision for the report.',
  'Issue not found.',
  'This issue has already been decided.',
  'The order is closed for this decision.',
  'The order was never paid, so nothing can be refunded or credited.',
  'Resolve the earlier card refund before approving another refund.',
  'This was paid as part of a table bill. The restaurant can refund the share from its dine-in payments, or you can approve credit.',
  'The restaurant has already refunded this meal on the table bill.',
  'Review flag not found.',
  'This flag has already been decided.',
  'This review is not waiting for a decision.',
])

describe('refusals', () => {
  test.each(SPOKEN_TO_PEOPLE)('%s has no sentence in English only', (file) => {
    const source = readFileSync(join(root, `app/Actions/${file}.ts`), 'utf8')
    const written = [...source.matchAll(/\b(?:reason|message|error): (['"`])([A-Z$][^\n]*? [^\n]*?)\1/g)].map(match => match[2]!)
    // A ledger note about a credit is a record, not something said to anyone.
    expect(written.filter(text => !OPERATOR_ONLY.has(text) && !text.startsWith('Order #'))).toEqual([])
  })
})
