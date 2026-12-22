import { db } from '@stacksjs/database/runtime'
import { mailFake, sentEmails } from '@stacksjs/testing'
import { describe, expect, test } from 'bun:test'
import { claims, decideClaim, expireUnconfirmedClaims, submitClaim, submitNewBusinessAndClaim, verifyClaimEmail } from '../../app/Actions/Claim/claims'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

function seedListing(slug: string, website = 'https://lindenhof-cafe.de') {
  const [marketId] = database.seed('markets', [factory.market({ slug: `mkt-${slug}`, currency: 'eur' })])
  const [businessId] = database.seed('businesses', [factory.business({
    slug,
    name: `Listing ${slug}`,
    website,
    is_partner: 0,
    is_claimed: 0,
    market_id: marketId,
  })])
  return Number(businessId)
}

function seedUser(email: string, verified: boolean): number {
  const [id] = database.seed('users', [{
    uuid: crypto.randomUUID(),
    name: 'Claimant',
    email,
    password: 'hash',
    email_verified_at: verified ? '2026-01-01 00:00:00' : null,
  }])
  return Number(id)
}

function tokenFromLastMail(): string {
  const mail = sentEmails().at(-1)
  const match = String(mail?.text ?? '').match(/claim_token=([\w-]+)/)
  expect(match).not.toBeNull()
  return match![1]!
}

async function ownerOf(businessId: number, userId: number) {
  const business = await db.selectFrom('businesses').where('id', '=', businessId).select(['is_claimed', 'team_id']).executeTakeFirst() as { is_claimed: number, team_id: number | null }
  if (!business.team_id)
    return { claimed: Number(business.is_claimed) === 1, member: false }
  const member = await db.selectFrom('team_members').where('team_id', '=', Number(business.team_id)).where('user_id', '=', userId).select(['id']).executeTakeFirst()
  return { claimed: Number(business.is_claimed) === 1, member: Boolean(member) }
}

describe('claim mailbox verification', () => {
  test('a domain match counts as verified only after the claimant opens the mailed link, once', async () => {
    mailFake()
    seedListing('lindenhof-cafe')

    const submitted = await submitClaim({
      businessSlug: 'lindenhof-cafe',
      claimantName: 'Lena Hof',
      claimantEmail: 'lena@lindenhof-cafe.de',
      message: '',
      intent: 'claim_orders',
    })
    expect(submitted.ok).toBe(true)
    expect(submitted.verificationSent).toBe(true)
    expect(sentEmails()).toHaveLength(1)
    expect(sentEmails()[0]?.to).toBe('lena@lindenhof-cafe.de')

    let row = (await claims('pending')).find(claim => claim.id === submitted.claimId)
    expect(row?.domainMatch).toBe(true)
    expect(row?.emailVerified).toBe(false)
    expect(row?.domainVerified).toBe(false)

    const token = tokenFromLastMail()
    expect((await verifyClaimEmail('not-a-real-token-but-long-enough')).code).toBe('verification_invalid')

    const verified = await verifyClaimEmail(token)
    expect(verified.ok).toBe(true)
    expect(verified.referenceCode).toBe(submitted.referenceCode)

    row = (await claims('pending')).find(claim => claim.id === submitted.claimId)
    expect(row?.emailVerified).toBe(true)
    expect(row?.domainVerified).toBe(true)

    // The token is spent.
    expect((await verifyClaimEmail(token)).code).toBe('verification_invalid')
  })

  test('a confirmation link expires after a week', async () => {
    mailFake()
    seedListing('kiosk-am-markt')
    const submitted = await submitClaim({
      businessSlug: 'kiosk-am-markt',
      claimantName: 'Kai',
      claimantEmail: 'kai@kiosk-am-markt.de',
      message: '',
    })
    const token = tokenFromLastMail()
    await db.updateTable('claims').set({ verification_sent_at: '2026-01-01 00:00:00' } as never).where('id', '=', submitted.claimId!).execute()
    expect((await verifyClaimEmail(token)).code).toBe('verification_expired')
  })
})

describe('approving an ownership claim', () => {
  test('links only an account whose own email is verified and equals the claimant email', async () => {
    mailFake()
    const businessId = seedListing('unverified-owner', 'https://unverified-owner.de')
    const squatter = seedUser('owner@unverified-owner.de', false)

    const submitted = await submitClaim({
      businessSlug: 'unverified-owner',
      claimantName: 'Somebody',
      claimantEmail: 'owner@unverified-owner.de',
      message: '',
      intent: 'claim_orders',
    })
    expect(submitted.ok).toBe(true)
    expect((await decideClaim(submitted.claimId!, 'approved')).ok).toBe(true)

    const result = await ownerOf(businessId, squatter)
    expect(result.claimed).toBe(true)
    expect(result.member).toBe(false)
    const roles = await db.unsafe('SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ?', [squatter]).execute() as unknown as Array<{ n: number }>
    expect(Number(roles[0]?.n ?? 0)).toBe(0)
  })

  test('a verified account under the claimant email becomes the owner', async () => {
    mailFake()
    const businessId = seedListing('verified-owner', 'https://verified-owner.de')
    const owner = seedUser('Owner@Verified-Owner.de', true)
    const submitted = await submitClaim({
      businessSlug: 'verified-owner',
      claimantName: 'Owner',
      claimantEmail: 'owner@verified-owner.de',
      message: '',
      intent: 'claim_manage',
    })
    expect((await decideClaim(submitted.claimId!, 'approved')).ok).toBe(true)
    expect(await ownerOf(businessId, owner)).toEqual({ claimed: true, member: true })
  })

  test('refuses a second owner and rejects the other claims waiting on the listing', async () => {
    mailFake()
    const businessId = seedListing('two-claimants')
    const first = await submitClaim({ businessSlug: 'two-claimants', claimantName: 'First', claimantEmail: 'first@two-claimants.test', message: '', intent: 'claim_orders' })
    expect(first.ok).toBe(true)

    // A second claim that slipped in (e.g. written before the one-pending rule).
    await db.insertInto('claims').values({
      uuid: crypto.randomUUID(),
      business_id: businessId,
      status: 'pending',
      claimant_name: 'Second',
      claimant_email: 'second@two-claimants.test',
      message: '[[tipami-claim:{"intent":"claim_orders","role":"owner","phone":"","website":"","domainMatch":false}]]\n',
    } as never).execute()
    const second = (await claims('pending')).find(claim => claim.claimantName === 'Second')!

    expect((await decideClaim(first.claimId!, 'approved')).ok).toBe(true)
    const after = (await claims()).find(claim => claim.id === second.id)
    expect(after?.status).toBe('rejected')

    // Even put back to pending, it cannot take over a claimed listing.
    await db.updateTable('claims').set({ status: 'pending' } as never).where('id', '=', second.id).execute()
    const refused = await decideClaim(second.id, 'approved')
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('already_claimed')
  })
})

describe('adding a place that is not listed', () => {
  test('creates no listing until the claim is approved, then lists it as supplied by the business', async () => {
    mailFake()
    const before = await db.selectFrom('businesses').select(db.fn.count('id').as('n')).executeTakeFirst() as { n: number }

    const created = await submitNewBusinessAndClaim({
      businessName: 'Pop-up Imbiss',
      address: 'Hauptstrasse 1',
      city: 'Muenster',
      countryCode: 'DE',
      latitude: 51.96,
      longitude: 7.62,
      claimantName: 'Pia',
      claimantEmail: 'pia@popup-imbiss.test',
      website: 'https://popup-imbiss.example',
      intent: 'remove_listing',
    })
    expect(created.ok).toBe(true)
    expect(created.intent).toBe('claim_orders')

    const during = await db.selectFrom('businesses').select(db.fn.count('id').as('n')).executeTakeFirst() as { n: number }
    expect(Number(during.n)).toBe(Number(before.n))

    const row = (await claims('pending')).find(claim => claim.id === created.claimId)
    expect(row?.isNewListing).toBe(true)
    expect(row?.businessName).toBe('Pop-up Imbiss')
    expect(row?.businessSlug).toBe('')

    // Rejected: still nothing listed.
    expect((await decideClaim(created.claimId!, 'rejected')).ok).toBe(true)
    const rejected = await db.selectFrom('businesses').where('name', '=', 'Pop-up Imbiss').select(['id']).executeTakeFirst()
    expect(rejected).toBeUndefined()

    const again = await submitNewBusinessAndClaim({
      businessName: 'Pop-up Imbiss',
      address: 'Hauptstrasse 1',
      city: 'Muenster',
      countryCode: 'DE',
      claimantName: 'Pia',
      claimantEmail: 'pia@popup-imbiss.test',
    })
    expect((await decideClaim(again.claimId!, 'approved')).ok).toBe(true)
    const listed = await db.selectFrom('businesses').where('name', '=', 'Pop-up Imbiss').select(['id', 'source', 'is_claimed']).executeTakeFirst() as { id: number, source: string, is_claimed: number }
    expect(listed.source).toBe('partner')
    expect(Number(listed.is_claimed)).toBe(1)
    const approved = (await claims('approved')).find(claim => claim.id === again.claimId)
    expect(approved?.isNewListing).toBe(false)
  })
})

describe('claims nobody has stood behind', () => {
  const claimAs = (businessSlug: string, claimantEmail: string) => submitClaim({ businessSlug, claimantName: 'Somebody', claimantEmail, message: '', intent: 'claim_orders' })

  test('do not hold a listing against its owner until the mailbox is confirmed', async () => {
    mailFake()
    const businessId = seedListing('squatted')
    expect((await claimAs('squatted', 'mallory@elsewhere.example')).ok).toBe(true)
    const owner = await claimAs('squatted', 'lena@lindenhof-cafe.de')
    expect(owner.ok).toBe(true)
    expect((await verifyClaimEmail(tokenFromLastMail())).ok).toBe(true)

    expect((await claimAs('squatted', 'late@elsewhere.example')).code).toBe('claim_pending')
    expect(await db.selectFrom('claims').where('business_id', '=', businessId).select(['id']).execute()).toHaveLength(2)
  })

  test('are replaced when the same inbox asks again, and only the newest link works', async () => {
    mailFake()
    seedListing('asked-twice')
    await claimAs('asked-twice', 'lena@lindenhof-cafe.de')
    const first = tokenFromLastMail()
    await claimAs('asked-twice', 'lena@lindenhof-cafe.de')
    const second = tokenFromLastMail()
    expect((await claims('pending'))).toHaveLength(1)
    expect((await verifyClaimEmail(first)).ok).toBe(false)
    expect((await verifyClaimEmail(second)).ok).toBe(true)
  })

  test('mail one inbox three times a day at most, however its address is written', async () => {
    mailFake()
    const slugs = ['mail-a', 'mail-b', 'mail-c', 'mail-d', 'mail-e']
    slugs.forEach(slug => seedListing(slug))
    for (const [index, slug] of slugs.slice(0, 3).entries())
      expect((await claimAs(slug, `victim+${index}@lindenhof-cafe.de`)).ok).toBe(true)
    const refused = await claimAs('mail-d', 'VICTIM@lindenhof-cafe.de')
    expect(refused).toMatchObject({ ok: false, code: 'mail_limit' })
    expect(sentEmails()).toHaveLength(3)
    expect((await claimAs('mail-e', 'neighbour@lindenhof-cafe.de')).ok).toBe(true)
  })

  test('are closed after two weeks, and confirmed ones are not', async () => {
    mailFake()
    seedListing('left-open')
    seedListing('confirmed')
    const open = await claimAs('left-open', 'a@lindenhof-cafe.de')
    const confirmed = await claimAs('confirmed', 'b@lindenhof-cafe.de')
    await verifyClaimEmail(tokenFromLastMail())
    const day = 24 * 60 * 60 * 1000
    expect(await expireUnconfirmedClaims(new Date(Date.now() + 13 * day))).toBe(0)
    expect(await expireUnconfirmedClaims(new Date(Date.now() + 15 * day))).toBe(1)
    expect((await claims('pending')).map(claim => claim.id)).toEqual([confirmed.claimId!])
    expect((await claims('rejected')).map(claim => claim.id)).toEqual([open.claimId!])
  })
})
