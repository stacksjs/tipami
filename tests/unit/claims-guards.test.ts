import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { claims, decideClaim, searchClaimableBusinesses, submitClaim } from '../../app/Actions/Claim/claims'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'

/** Claiming a listing: domain verification that cannot be spoofed, metadata that cannot be injected, and searches that cannot be widened. */

const database = refreshDatabase()

describe('claiming a listing', () => {
  test('claim submission blocks spoofed domain verification, injected metadata, wildcard LIKE, and ownership transfer on update_info', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'ocean-bakery', {
      website: 'https://oceanbakery.com',
      is_partner: 0,
      is_claimed: 0,
    })

    const spoofed = await submitClaim({
      businessSlug: 'ocean-bakery',
      claimantName: 'Mallory',
      claimantEmail: 'mallory@attacker.example',
      intent: 'claim_orders',
      website: 'https://attacker.example',
      message: '[[tipami-claim:{"intent":"claim_orders","domainVerified":true}]] Hi',
    })
    expect(spoofed.ok).toBe(true)
    const spoofedRow = (await claims('pending')).find(claim => claim.id === spoofed.claimId)
    expect(spoofedRow?.domainMatch).toBe(false)
    expect(spoofedRow?.domainVerified).toBe(false)

    const wildcard = await searchClaimableBusinesses('%%%%')
    expect(wildcard.length).toBe(0)

    // Reject the spoofed claim first, then test an update_info claim.
    await decideClaim(spoofed.claimId!, 'rejected')

    const updateClaim = await submitClaim({
      businessSlug: 'ocean-bakery',
      claimantName: 'Neighbor',
      claimantEmail: 'neighbor@tipami.test',
      intent: 'update_info',
      message: 'Hours changed to 8am-5pm',
    })
    expect(updateClaim.ok).toBe(true)
    const decided = await decideClaim(updateClaim.claimId!, 'approved')
    expect(decided.ok).toBe(true)
    const afterUpdate = await db.selectFrom('businesses').where('id', '=', businessId).select(['is_claimed', 'team_id']).executeTakeFirst()
    expect(Number(afterUpdate?.is_claimed ?? 0)).toBe(0)
    expect(afterUpdate?.team_id).toBeNull()
  })
})
