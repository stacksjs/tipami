import { createHash, randomBytes } from 'node:crypto'
import { db, parseSqlDateTime, sqlDateTime, sqliteWriteOptions } from '@stacksjs/database'
import { mail } from '@stacksjs/email'
import { log } from '@stacksjs/logging'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { BUSINESS_TYPES } from '../../Validators/BusinessType'
import type { Viewer } from '../Account/access'
import { mayActOn, mayApproveClaim } from '../Account/demo-scope'
import { hidesAddress, publicAddress } from '../Business/privacy'
import { buildCustomRegion, countryDefaultsFor, regionBySlug, slugifyCityName } from '../Business/regions'
import { t, translateFor } from '../Locale/translate'
import { requestLocale, storefrontOrigin } from '../Request/context'
import { escapeHtml, isDeliverableEmail } from '../Notify/email'

/**
 * Self-serve restaurant claiming and directory onboarding.
 *
 * Restaurant owners can:
 *   1. Search any listed place worldwide and submit a 60-second claim with
 *      their goal (manage listing, enable 0%-commission ordering, update
 *      details, or remove the listing), role, phone, and website.
 *   2. Propose their restaurant if it is not yet listed. The proposal rides on
 *      the claim (`proposed_listing`) and the listing is only created when an
 *      admin approves it, so nothing a stranger types is ever public first.
 *   3. Confirm the claimant address: every claim mails a one-time link to
 *      `claimant_email`, and until it is opened the address is just text
 *      somebody typed. A domain match against the listing's website counts
 *      as verified only once that mailbox is proven.
 *   4. Receive owner team access to `/manage` when approved, but only for a
 *      Tipami account whose own email is verified and equals the claimant
 *      email. Registration does not require a verified address, so an
 *      unverified account under the same address proves nothing.
 */

export type ClaimStatus = 'pending' | 'approved' | 'rejected'
export type ClaimIntent = 'claim_manage' | 'claim_orders' | 'update_info' | 'remove_listing'
export type ClaimRole = 'owner' | 'manager' | 'chef' | 'representative'

export interface ClaimInput {
  businessSlug: string
  claimantName: string
  claimantEmail: string
  message: string
  role?: string
  phone?: string
  website?: string
  intent?: string
}

export interface NewBusinessClaimInput {
  businessName: string
  businessType?: string
  cuisine?: string
  address: string
  city: string
  postalCode?: string
  countryCode?: string
  latitude?: number
  longitude?: number
  claimantName: string
  claimantEmail: string
  role?: string
  phone?: string
  website?: string
  intent?: string
  message?: string
}

const VALID_INTENTS = new Set<ClaimIntent>(['claim_manage', 'claim_orders', 'update_info', 'remove_listing'])
const VALID_ROLES = new Set<ClaimRole>(['owner', 'manager', 'chef', 'representative'])
const ALLOWED_TYPES = new Set<string>(BUSINESS_TYPES)
const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com',
  'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'web.de', 'gmx.de',
  'gmx.net', 't-online.de', 'freenet.de', 'posteo.de', 'ziggo.nl', 'kpnmail.nl',
])

const META_PREFIX = '[[tipami-claim:'
const META_SUFFIX = ']]\n'

export interface ClaimMeta {
  intent: ClaimIntent
  role: ClaimRole
  phone: string
  website: string
  /**
   * The typed claimant address is on the listing's own website domain. A hint
   * for the reviewer, not proof: it means something only after the mailbox
   * confirmed the claim (`claims.email_verified_at`).
   */
  domainMatch: boolean
}

/** A place proposed through "Add your restaurant", created only on approval. */
export interface ProposedListing {
  name: string
  type: string
  cuisine: string
  address: string
  city: string
  postalCode: string
  countryCode: string
  latitude: number
  longitude: number
  phone: string
  website: string
}

/** How long a mailed claim confirmation link works. */
const CLAIM_VERIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Confirmation mails one inbox gets in a day, whoever is asking for them. */
const CLAIM_MAILS_PER_DAY = 3

/** An unopened link stops working after a week; the claim behind it is closed after two. */
const UNCONFIRMED_CLAIM_DAYS = 14

type ClaimRefusalCode
  = | 'business_missing'
    | 'already_partner'
    | 'already_claimed'
    | 'name_required'
    | 'email_invalid'
    | 'claim_pending'
    | 'business_name_required'
    | 'city_required'
    | 'decision_invalid'
    | 'claim_missing'
    | 'claim_decided'
    | 'verification_invalid'
    | 'demo_scope'
    | 'demo_scope_approve'
    | 'verification_expired'
    | 'mail_limit'

function refusal(code: ClaimRefusalCode, values?: Record<string, string | number>): { ok: false, reason: string, code: ClaimRefusalCode } {
  return { ok: false, reason: t(`claim_errors.${code}`, values), code }
}

function hashVerificationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** One inbox, however it is written: `Lena+a@x.de` and `lena@x.de` are the same person's. */
function inboxOf(email: string): string {
  const [local = '', domain = ''] = email.trim().toLowerCase().split('@')
  return `${local.replace(/\+.*$/, '')}@${domain}`
}

/**
 * Whether this inbox has had its share of confirmation mails today. The form
 * is open to anybody, so without this it would mail a stranger as often as
 * somebody cared to press the button. Called inside the claim's transaction.
 */
async function mailedEnough(email: string): Promise<boolean> {
  if (!isDeliverableEmail(email))
    return false
  const domain = inboxOf(email).split('@')[1] ?? ''
  const recent = await db.unsafe(
    `SELECT claimant_email FROM claims
     WHERE julianday(verification_sent_at) > julianday(?) AND LOWER(claimant_email) LIKE ? ESCAPE '\\'`,
    [new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), `%@${domain.replace(/[\\%_]/g, ch => `\\${ch}`)}`],
  ).execute() as unknown as Array<{ claimant_email: string }>
  return recent.filter(row => inboxOf(String(row.claimant_email)) === inboxOf(email)).length >= CLAIM_MAILS_PER_DAY
}

/**
 * Close claims whose confirmation mail was never answered, so the reviewers'
 * queue holds what somebody stands behind. Claims from before confirmation
 * mails, and those no mail could reach, are left for a person to decide.
 */
export async function expireUnconfirmedClaims(now = new Date()): Promise<number> {
  const closed = await db.unsafe(
    `UPDATE claims SET status = 'rejected', decided_at = ?, verification_token_hash = NULL
     WHERE status = 'pending' AND COALESCE(email_verified_at, '') = '' AND verification_token_hash IS NOT NULL
       AND julianday(verification_sent_at) < julianday(?)
     RETURNING id`,
    [sqlDateTime(now), new Date(now.getTime() - UNCONFIRMED_CLAIM_DAYS * 24 * 60 * 60 * 1000).toISOString()],
  ).execute() as unknown as Array<{ id: number }>
  return closed.length
}

/**
 * A fresh confirmation token for a claim: the hash is stored on the claim, the
 * token itself only travels in the mail. Called inside the claim's transaction.
 */
async function issueVerification(claimId: number, email: string): Promise<string | null> {
  if (!isDeliverableEmail(email))
    return null
  const token = randomBytes(32).toString('base64url')
  await db.updateTable('claims')
    .set({ verification_token_hash: hashVerificationToken(token), verification_sent_at: sqlDateTime() } as never)
    .where('id', '=', claimId)
    .execute()
  return token
}

/**
 * Mail the confirmation link, after the claim has committed. A failed send
 * leaves the claim unconfirmed, which is what the reviewer then sees.
 */
async function sendClaimVerification(input: { claimId: number, email: string, name: string, businessName: string, token: string, locale: string }): Promise<boolean> {
  const link = `${storefrontOrigin()}/partner?claim_token=${encodeURIComponent(input.token)}`
  const reference = formatClaimReference(input.claimId)
  const values = { name: input.name, business: input.businessName, reference }
  try {
    const result = await mail.send({
      to: input.email,
      subject: translateFor('claim_mail.subject', input.locale, values),
      text: `${translateFor('claim_mail.body', input.locale, values)}\n\n${link}\n\n${translateFor('claim_mail.ignore', input.locale, values)}`,
      html: `<p>${escapeHtml(translateFor('claim_mail.body', input.locale, values))}</p><p><a href="${escapeHtml(link)}">${escapeHtml(translateFor('claim_mail.cta', input.locale, values))}</a></p><p>${escapeHtml(translateFor('claim_mail.ignore', input.locale, values))}</p>`,
      idempotencyKey: `tipami-claim-verify-${input.claimId}`,
    })
    return Boolean(result?.success)
  }
  catch (error) {
    log.warn('[tipami:claims] the claim confirmation email could not be sent', { claimId: input.claimId, error: String(error) })
    return false
  }
}

function normalizeIntent(raw?: string): ClaimIntent {
  const value = String(raw ?? '').trim().toLowerCase() as ClaimIntent
  return VALID_INTENTS.has(value) ? value : 'claim_manage'
}

function normalizeRole(raw?: string): ClaimRole {
  const value = String(raw ?? '').trim().toLowerCase() as ClaimRole
  return VALID_ROLES.has(value) ? value : 'owner'
}

function hostnameFromUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed)
    return ''
  try {
    const url = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`)
    return url.hostname.toLowerCase().replace(/^www\./, '')
  }
  catch {
    return ''
  }
}

const SHARED_WEBSITE_HOSTS = new Set([
  'wixsite.com', 'squarespace.com', 'wordpress.com', 'blogspot.com', 'weebly.com',
  'shopify.com', 'myshopify.com', 'github.io', 'netlify.app', 'vercel.app',
  'facebook.com', 'instagram.com', 'linktr.ee', 'yelp.com', 'google.com', 'tripadvisor.com',
])

function sanitizeWebsiteUrl(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().slice(0, 200)
  if (!trimmed)
    return ''
  try {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    const url = new URL(candidate)
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      return ''
    if (!url.hostname || !url.hostname.includes('.'))
      return ''
    return url.toString()
  }
  catch {
    return ''
  }
}

export function emailMatchesBusinessDomain(email: string, website?: string | null): boolean {
  const at = email.lastIndexOf('@')
  if (at === -1)
    return false
  const emailDomain = email.slice(at + 1).toLowerCase().trim()
  if (!emailDomain || FREE_MAIL_DOMAINS.has(emailDomain) || SHARED_WEBSITE_HOSTS.has(emailDomain))
    return false
  const siteHost = hostnameFromUrl(String(website ?? ''))
  if (!siteHost || SHARED_WEBSITE_HOSTS.has(siteHost))
    return false
  for (const host of SHARED_WEBSITE_HOSTS) {
    if (siteHost.endsWith(`.${host}`))
      return false
  }
  return emailDomain === siteHost || emailDomain.endsWith(`.${siteHost}`)
}

function encodeClaimMessage(meta: ClaimMeta, body: string): string {
  // Always strip any user-injected metadata prefix and serialize trusted ClaimMeta explicitly.
  const cleanBody = body.trim().replace(/^\[\[tipami-claim:[^\n]*\]\]\s*/i, '')
  return `${META_PREFIX}${JSON.stringify(meta)}${META_SUFFIX}${cleanBody}`
}

function decodeClaimMessage(raw: string): { meta: ClaimMeta, body: string } {
  const fallback: ClaimMeta = {
    intent: 'claim_manage',
    role: 'owner',
    phone: '',
    website: '',
    domainMatch: false,
  }
  if (!raw.startsWith(META_PREFIX))
    return { meta: fallback, body: raw }
  const end = raw.indexOf(META_SUFFIX)
  if (end === -1)
    return { meta: fallback, body: raw }
  try {
    // Claims written before mailbox confirmation stored the same domain
    // comparison as `domainVerified`; it was only ever a match.
    const parsed = JSON.parse(raw.slice(META_PREFIX.length, end)) as Partial<ClaimMeta> & { domainVerified?: boolean }
    return {
      meta: {
        intent: normalizeIntent(parsed.intent),
        role: normalizeRole(parsed.role),
        phone: String(parsed.phone ?? '').trim(),
        website: String(parsed.website ?? '').trim(),
        domainMatch: Boolean(parsed.domainMatch ?? parsed.domainVerified),
      },
      body: raw.slice(end + META_SUFFIX.length).trim(),
    }
  }
  catch {
    return { meta: fallback, body: raw }
  }
}

function formatClaimReference(claimId: number): string {
  return `CLM-${String(Math.max(1, claimId)).padStart(5, '0')}`
}

export interface SubmitClaimResult {
  ok: boolean
  claimId?: number
  referenceCode?: string
  /** A confirmation link went to the claimant address. */
  verificationSent?: boolean
  intent?: ClaimIntent
  businessName?: string
  businessSlug?: string
  reason?: string
  code?: ClaimRefusalCode
}

export async function submitClaim(input: ClaimInput): Promise<SubmitClaimResult> {
  const locale = requestLocale()
  const outcome = await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('businesses.slug', '=', String(input.businessSlug))
      .where('businesses.deleted_at', 'is', null)
      .leftJoin('listing_merges', 'listing_merges.source_business_id', '=', 'businesses.id')
      .where('listing_merges.id', 'is', null)
      .select(['businesses.id as id', 'businesses.name as name', 'businesses.slug as slug', 'businesses.is_partner as is_partner', 'businesses.is_claimed as is_claimed', 'businesses.website as website'])
      .executeTakeFirst() as { id: number, name: string, slug: string, is_partner: number, is_claimed?: number, website?: string | null } | undefined

    if (!business)
      return refusal('business_missing')

    if (Number(business.is_partner) === 1)
      return refusal('already_partner', { name: business.name })

    const message = String(input.message ?? '').trim().slice(0, 1800)
    const role = normalizeRole(input.role)
    const intent = normalizeIntent(input.intent)
    const phone = String(input.phone ?? '').trim().slice(0, 40)
    const website = sanitizeWebsiteUrl(input.website)

    if (Number(business.is_claimed ?? 0) === 1 && (intent === 'claim_manage' || intent === 'claim_orders'))
      return refusal('already_claimed', { name: business.name })

    const checked = await validateActionPayload(
      {
        claimantName: String(input.claimantName ?? '').trim().slice(0, 120),
        claimantEmail: String(input.claimantEmail ?? '').trim().slice(0, 200),
      },
      {
        claimantName: 'trimmed-text:2,120',
        claimantEmail: 'email',
      },
    )

    if (!checked.valid) {
      if (checked.errors.claimantName)
        return refusal('name_required')
      return refusal('email_invalid')
    }

    const name = String(checked.validated.claimantName)
    const email = String(checked.validated.claimantEmail)

    // Only a claim somebody confirmed from their inbox holds the listing.
    // Otherwise one made-up address would keep the real owner out for good.
    const pending = await db.selectFrom('claims')
      .where('business_id', '=', Number(business.id))
      .where('status', '=', 'pending')
      .select(['id', 'claimant_email', 'email_verified_at'])
      .execute() as Array<{ id: number, claimant_email: string, email_verified_at: string | null }>

    if (pending.some(claim => claim.email_verified_at))
      return refusal('claim_pending')

    if (await mailedEnough(email))
      return refusal('mail_limit')

    // Asking again replaces this person's own unconfirmed claim and its old link.
    for (const earlier of pending.filter(claim => inboxOf(claim.claimant_email) === inboxOf(email))) {
      await db.updateTable('claims')
        .set({ status: 'rejected', decided_at: sqlDateTime(), verification_token_hash: null } as never)
        .where('id', '=', Number(earlier.id))
        .execute()
    }

    // Only compare against the existing authoritative business.website, never a claimant-supplied website.
    const domainMatch = emailMatchesBusinessDomain(email, business.website)
    const encodedMessage = encodeClaimMessage({ intent, role, phone, website, domainMatch }, message)
    const uuid = crypto.randomUUID()

    await db.insertInto('claims').values({
      uuid,
      business_id: Number(business.id),
      status: 'pending',
      claimant_name: name,
      claimant_email: email,
      message: encodedMessage,
      decided_at: null,
    } as never).executeTakeFirst()

    const created = await db.selectFrom('claims')
      .where('uuid', '=', uuid)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    const claimId = Number(created?.id ?? 0)
    const token = await issueVerification(claimId, email)
    return {
      ok: true as const,
      claimId,
      token,
      name,
      email,
      intent,
      businessName: business.name,
      businessSlug: business.slug,
    }
  }, sqliteWriteOptions())

  if (!outcome.ok)
    return outcome

  const verificationSent = outcome.token
    ? await sendClaimVerification({ claimId: outcome.claimId, email: outcome.email, name: outcome.name, businessName: outcome.businessName, token: outcome.token, locale })
    : false

  return {
    ok: true,
    claimId: outcome.claimId,
    referenceCode: formatClaimReference(outcome.claimId),
    verificationSent,
    intent: outcome.intent,
    businessName: outcome.businessName,
    businessSlug: outcome.businessSlug,
  }
}

/**
 * Open the link mailed to a claimant. Proves the claimant controls the
 * address they typed, which is what the reviewer needs before trusting a
 * domain match. The token works once, for a pending claim, for a week.
 */
export async function verifyClaimEmail(rawToken: string): Promise<{ ok: boolean, referenceCode?: string, businessName?: string, reason?: string, code?: ClaimRefusalCode }> {
  const token = String(rawToken ?? '').trim()
  if (token.length < 20 || token.length > 100)
    return refusal('verification_invalid')

  return await db.transaction(async () => {
    const claim = await db.selectFrom('claims')
      .where('verification_token_hash', '=', hashVerificationToken(token))
      .select(['id', 'status', 'business_id', 'proposed_listing', 'verification_sent_at'])
      .executeTakeFirst() as { id: number, status: string, business_id: number | null, proposed_listing: string | null, verification_sent_at: string | null } | undefined

    if (!claim || claim.status !== 'pending')
      return refusal('verification_invalid')

    const sentAt = parseSqlDateTime(claim.verification_sent_at)?.valueOf() ?? 0
    if (Date.now() - sentAt > CLAIM_VERIFICATION_TTL_MS)
      return refusal('verification_expired')

    await db.updateTable('claims')
      .set({ email_verified_at: sqlDateTime(), verification_token_hash: null } as never)
      .where('id', '=', Number(claim.id))
      .execute()

    const proposed = parseProposedListing(claim.proposed_listing)
    const business = claim.business_id
      ? await db.selectFrom('businesses').where('id', '=', Number(claim.business_id)).select(['name']).executeTakeFirst() as { name: string } | undefined
      : undefined

    return {
      ok: true,
      referenceCode: formatClaimReference(Number(claim.id)),
      businessName: business?.name ?? proposed?.name ?? '',
    }
  }, sqliteWriteOptions())
}

function parseProposedListing(raw: unknown): ProposedListing | null {
  if (typeof raw !== 'string' || !raw)
    return null
  try {
    const parsed = JSON.parse(raw) as Partial<ProposedListing>
    if (!parsed || typeof parsed !== 'object' || !parsed.name || !parsed.city)
      return null
    return {
      name: String(parsed.name),
      type: ALLOWED_TYPES.has(String(parsed.type)) ? String(parsed.type) : 'restaurant',
      cuisine: String(parsed.cuisine ?? ''),
      address: String(parsed.address ?? ''),
      city: String(parsed.city),
      postalCode: String(parsed.postalCode ?? ''),
      countryCode: String(parsed.countryCode ?? ''),
      latitude: Number(parsed.latitude ?? 0),
      longitude: Number(parsed.longitude ?? 0),
      phone: String(parsed.phone ?? ''),
      website: sanitizeWebsiteUrl(parsed.website),
    }
  }
  catch {
    return null
  }
}

export interface ClaimableBusinessHit {
  slug: string
  name: string
  type: string
  cuisine: string
  address: string
  city: string
  website: string
  isPartner: boolean
  isClaimed: boolean
  hasPendingClaim: boolean
}

/** Fast lookup of claimable listings across every city and country in the directory. */
export async function searchClaimableBusinesses(rawQuery: string, limit = 10, options: { includePartners?: boolean } = {}): Promise<ClaimableBusinessHit[]> {
  const q = String(rawQuery ?? '').trim().toLowerCase()
  if (q.length < 2)
    return []

  const safeLimit = Math.max(1, Math.min(25, Math.round(limit)))
  const escaped = q.replace(/[\\%_]/g, ch => `\\${ch}`)
  const pattern = `%${escaped}%`
  const prefixPattern = `${escaped}%`
  const rows = await db.unsafe(`
    SELECT
      b.id,
      b.slug,
      b.name,
      b.type,
      COALESCE(b.cuisine, '') AS cuisine,
      COALESCE(b.address, '') AS address,
      COALESCE(b.city, '') AS city,
      COALESCE(b.website, '') AS website,
      b.is_partner,
      COALESCE(b.is_claimed, 0) AS is_claimed,
      EXISTS(
        SELECT 1 FROM claims c
        WHERE c.business_id = b.id AND c.status = 'pending' AND COALESCE(c.email_verified_at, '') != ''
      ) AS has_pending_claim
    FROM businesses b
    LEFT JOIN listing_merges lm ON lm.source_business_id = b.id
    WHERE b.deleted_at IS NULL
      AND (? = 1 OR b.is_partner = 0)
      AND lm.id IS NULL
      AND (
        LOWER(b.name) LIKE ? ESCAPE '\\'
        OR LOWER(b.city) LIKE ? ESCAPE '\\'
        OR (b.type != 'home_kitchen' AND LOWER(COALESCE(b.address, '')) LIKE ? ESCAPE '\\')
        OR LOWER(COALESCE(b.cuisine, '')) LIKE ? ESCAPE '\\'
      )
    ORDER BY
      CASE WHEN LOWER(b.name) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
      b.is_claimed ASC,
      b.name ASC
    LIMIT ?
  `, [options.includePartners ? 1 : 0, pattern, pattern, pattern, pattern, prefixPattern, safeLimit]).execute() as unknown as Array<Record<string, unknown>>

  return rows.map(row => ({
    slug: String(row.slug ?? ''),
    name: String(row.name ?? ''),
    type: String(row.type ?? 'restaurant'),
    cuisine: String(row.cuisine ?? ''),
    address: publicAddress(row.address, row.type),
    city: String(row.city ?? ''),
    website: hidesAddress(row.type) ? '' : String(row.website ?? ''),
    isPartner: Number(row.is_partner) === 1,
    isClaimed: Number(row.is_claimed ?? 0) === 1,
    hasPendingClaim: Number(row.has_pending_claim ?? 0) === 1,
  }))
}

/**
 * Propose an unlisted restaurant anywhere in the world and open its owner
 * claim. Nothing public is created here: the place is kept on the claim as
 * `proposed_listing` and becomes a listing only when an admin approves the
 * claim (see `createProposedListing`).
 */
export async function submitNewBusinessAndClaim(input: NewBusinessClaimInput): Promise<SubmitClaimResult> {
  const locale = requestLocale()
  const checked = await validateActionPayload(
    {
      businessName: String(input.businessName ?? '').trim().slice(0, 100),
      city: String(input.city ?? '').trim().slice(0, 100),
      claimantName: String(input.claimantName ?? '').trim().slice(0, 120),
      claimantEmail: String(input.claimantEmail ?? '').trim().slice(0, 200),
    },
    {
      businessName: 'trimmed-text:2,100',
      city: 'trimmed-text:2,100',
      claimantName: 'trimmed-text:2,120',
      claimantEmail: 'email',
    },
  )

  if (!checked.valid) {
    if (checked.errors.businessName)
      return refusal('business_name_required')
    if (checked.errors.city)
      return refusal('city_required')
    if (checked.errors.claimantName)
      return refusal('name_required')
    return refusal('email_invalid')
  }

  const businessName = String(checked.validated.businessName)
  const rawType = String(input.businessType ?? 'restaurant').trim().toLowerCase()
  const type = ALLOWED_TYPES.has(rawType) ? rawType : 'restaurant'
  const cuisine = String(input.cuisine ?? '').trim().slice(0, 120)
  const address = String(input.address ?? '').trim().slice(0, 240)
  const city = String(checked.validated.city)
  const postalCode = String(input.postalCode ?? '').trim().slice(0, 30)
  const claimantName = String(checked.validated.claimantName)
  const claimantEmail = String(checked.validated.claimantEmail)
  const phone = String(input.phone ?? '').trim().slice(0, 40)
  const website = sanitizeWebsiteUrl(input.website)
  const role = normalizeRole(input.role)
  // A place that is not listed can only be claimed; there is nothing to correct or remove.
  const intent = normalizeIntent(input.intent) === 'claim_manage' ? 'claim_manage' : 'claim_orders'
  const message = String(input.message ?? '').trim().slice(0, 1600)

  const defaults = countryDefaultsFor(input.countryCode)
  const rawLat = Number(input.latitude)
  const rawLng = Number(input.longitude)
  const hasCoords = input.latitude !== undefined && input.longitude !== undefined
    && Number.isFinite(rawLat) && Number.isFinite(rawLng)
    && rawLat >= -90 && rawLat <= 90 && rawLng >= -180 && rawLng <= 180
    && (rawLat !== 0 || rawLng !== 0)
  const cityPreset = !hasCoords ? regionBySlug(slugifyCityName(city)) : undefined
  const proposed: ProposedListing = {
    name: businessName,
    type,
    cuisine,
    address: address || city,
    city,
    postalCode,
    countryCode: defaults.countryCode,
    latitude: hasCoords ? rawLat : (cityPreset?.latitude ?? 0),
    longitude: hasCoords ? rawLng : (cityPreset?.longitude ?? 0),
    phone,
    website,
  }
  const domainMatch = emailMatchesBusinessDomain(claimantEmail, website)
  const encodedMessage = encodeClaimMessage({ intent, role, phone, website, domainMatch }, message || 'Submitted new business listing for claiming.')

  const outcome = await db.transaction(async () => {
    if (await mailedEnough(claimantEmail))
      return refusal('mail_limit')

    const uuid = crypto.randomUUID()
    await db.insertInto('claims').values({
      uuid,
      business_id: null,
      status: 'pending',
      claimant_name: claimantName,
      claimant_email: claimantEmail,
      message: encodedMessage,
      proposed_listing: JSON.stringify(proposed),
      decided_at: null,
    } as never).executeTakeFirst()

    const created = await db.selectFrom('claims')
      .where('uuid', '=', uuid)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    const claimId = Number(created?.id ?? 0)
    return { ok: true as const, claimId, token: await issueVerification(claimId, claimantEmail) }
  }, sqliteWriteOptions())

  if (!outcome.ok)
    return outcome

  const verificationSent = outcome.token
    ? await sendClaimVerification({ claimId: outcome.claimId, email: claimantEmail, name: claimantName, businessName, token: outcome.token, locale })
    : false

  return {
    ok: true,
    claimId: outcome.claimId,
    referenceCode: formatClaimReference(outcome.claimId),
    verificationSent,
    intent,
    businessName,
  }
}

/**
 * Turn an approved proposal into a listing: reuse or open the city's market,
 * pick a free slug, and record the place as supplied by the business itself
 * (`source: 'partner'`), never as curated. Runs inside `decideClaim`'s
 * transaction.
 */
async function createProposedListing(proposed: ProposedListing): Promise<number> {
  const defaults = countryDefaultsFor(proposed.countryCode)
  const customRegion = buildCustomRegion({
    name: proposed.city,
    countryCode: defaults.countryCode,
    latitude: proposed.latitude,
    longitude: proposed.longitude,
  })

  let marketRow = await db.selectFrom('markets')
    .where('slug', '=', customRegion.market)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!marketRow) {
    const marketLocale = defaults.locale === 'de' || defaults.locale === 'nl' ? defaults.locale : 'en'
    await db.insertInto('markets').values({
      uuid: crypto.randomUUID(),
      slug: customRegion.market,
      name: proposed.city,
      city: proposed.city,
      country_code: defaults.countryCode,
      currency: defaults.currency,
      timezone: defaults.timezone,
      locale: marketLocale,
      tax_mode: defaults.currency === 'eur' ? 'inclusive' : 'exclusive',
      default_tax_rate: defaults.currency === 'eur' ? 19 : 9.5,
      center_latitude: proposed.latitude,
      center_longitude: proposed.longitude,
      is_active: 1,
    } as never).executeTakeFirst()
    marketRow = await db.selectFrom('markets')
      .where('slug', '=', customRegion.market)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined
  }

  const baseSlug = `${slugifyCityName(proposed.city)}-${slugifyCityName(proposed.name)}`.slice(0, 60)
  let slug = baseSlug
  let suffix = 2
  while (await db.selectFrom('businesses').where('slug', '=', slug).select(['id']).executeTakeFirst()) {
    slug = `${baseSlug.slice(0, 54)}-${suffix++}`
  }

  const uuid = crypto.randomUUID()
  await db.insertInto('businesses').values({
    uuid,
    name: proposed.name,
    slug,
    type: proposed.type,
    cuisine: proposed.cuisine,
    description: '',
    address: proposed.address || proposed.city,
    city: proposed.city,
    postal_code: proposed.postalCode || null,
    latitude: proposed.latitude,
    longitude: proposed.longitude,
    phone: proposed.phone || null,
    website: proposed.website || null,
    price_tier: 2,
    is_partner: 0,
    is_claimed: 0,
    offers_delivery: 0,
    offers_pickup: 0,
    offers_dine_in: 1,
    offers_shop: 0,
    source: 'partner',
    source_name: proposed.name,
    market_id: Number(marketRow?.id ?? 1),
  } as never).executeTakeFirst()

  const created = await db.selectFrom('businesses')
    .where('uuid', '=', uuid)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined
  return Number(created?.id ?? 0)
}

export interface ClaimRow {
  id: number
  referenceCode: string
  status: string
  businessSlug: string
  businessName: string
  businessCity: string
  /** The place is not listed yet; approving the claim creates it. */
  isNewListing: boolean
  claimantName: string
  claimantEmail: string
  role: ClaimRole
  intent: ClaimIntent
  phone: string
  website: string
  /** The claimant opened the link mailed to `claimantEmail`. */
  emailVerified: boolean
  /** The claimant address is on the listing's website domain (unproven on its own). */
  domainMatch: boolean
  /** Both: a proven mailbox on the listing's own domain. */
  domainVerified: boolean
  message: string
  createdAt: unknown
  decidedAt: unknown
}

export async function claims(status?: ClaimStatus): Promise<ClaimRow[]> {
  const params: unknown[] = []
  const whereClause = status ? 'WHERE c.status = ?' : ''
  if (status)
    params.push(status)

  const rows = await db.unsafe(`
    SELECT
      c.id,
      c.status,
      c.business_id,
      c.claimant_name,
      c.claimant_email,
      c.message,
      c.created_at,
      c.decided_at,
      c.email_verified_at,
      c.proposed_listing,
      COALESCE(b.slug, '') AS business_slug,
      COALESCE(b.name, '') AS business_name,
      COALESCE(b.city, '') AS business_city
    FROM claims c
    LEFT JOIN businesses b ON b.id = c.business_id
    ${whereClause}
    ORDER BY c.id DESC
  `, params).execute() as unknown as Array<Record<string, unknown>>

  return rows.map((row) => {
    const decoded = decodeClaimMessage(String(row.message ?? ''))
    const proposed = row.business_id == null ? parseProposedListing(row.proposed_listing) : null
    const emailVerified = row.email_verified_at != null && row.email_verified_at !== ''
    const id = Number(row.id)
    return {
      id,
      referenceCode: formatClaimReference(id),
      status: String(row.status),
      businessSlug: String(row.business_slug ?? ''),
      businessName: String(row.business_name || proposed?.name || ''),
      businessCity: String(row.business_city || proposed?.city || ''),
      isNewListing: row.business_id == null && proposed !== null,
      claimantName: String(row.claimant_name ?? ''),
      claimantEmail: String(row.claimant_email ?? ''),
      role: decoded.meta.role,
      intent: decoded.meta.intent,
      phone: decoded.meta.phone,
      website: decoded.meta.website,
      emailVerified,
      domainMatch: decoded.meta.domainMatch,
      domainVerified: emailVerified && decoded.meta.domainMatch,
      message: decoded.body,
      createdAt: row.created_at ?? null,
      decidedAt: row.decided_at ?? null,
    }
  })
}

/**
 * Decide a claim.
 *
 * - Approving a removal request soft-deletes the listing immediately.
 * - Approving an `update_info` request applies sanitized contact edits without
 *   transferring business ownership.
 * - Approving an ownership claim creates the listing first when the claim
 *   proposed a new place, refuses a listing that is already claimed, marks
 *   `is_claimed = 1`, and rejects every other claim still waiting on the same
 *   listing. If a Tipami account with a verified email equal to
 *   `claimant_email` exists, it joins the business's team as an active owner
 *   and gets the `merchant` (or `farmer`) RBAC role for `/manage` and
 *   `/kitchen`. An account whose address was never confirmed is not linked:
 *   anybody can register under any address.
 *
 * All of it runs in one BEGIN IMMEDIATE transaction, so two approvals for the
 * same listing cannot both pass the `is_claimed` check.
 */
export async function decideClaim(claimId: number, decision: 'approved' | 'rejected', operator?: Viewer | null): Promise<{ ok: boolean, reason?: string, code?: ClaimRefusalCode }> {
  if (!['approved', 'rejected'].includes(decision))
    return refusal('decision_invalid')

  // The public demo operator decides only the demo's own claims: a real one
  // hands somebody's business, and its payouts, to whoever filed it.
  if (operator !== undefined && !await mayActOn(operator, { claim: Number(claimId) }))
    return refusal('demo_scope')
  if (operator !== undefined && decision === 'approved' && !await mayApproveClaim(operator, Number(claimId)))
    return refusal('demo_scope_approve')

  return await db.transaction(async () => {
    const claim = await db.selectFrom('claims')
      .where('id', '=', Number(claimId))
      .select(['id', 'status', 'business_id', 'claimant_email', 'message', 'proposed_listing'])
      .executeTakeFirst() as { id: number, status: string, business_id: number | null, claimant_email?: string, message?: string, proposed_listing?: string | null } | undefined

    if (!claim)
      return refusal('claim_missing')

    if (claim.status !== 'pending')
      return refusal('claim_decided', { status: claim.status })

    const now = sqlDateTime()

    if (decision === 'rejected') {
      await db.updateTable('claims')
        .set({ status: 'rejected', decided_at: now, verification_token_hash: null } as never)
        .where('id', '=', Number(claimId))
        .execute()
      return { ok: true }
    }

    const { meta } = decodeClaimMessage(String(claim.message ?? ''))
    const proposed = claim.business_id == null ? parseProposedListing(claim.proposed_listing) : null
    const ownership = meta.intent === 'claim_manage' || meta.intent === 'claim_orders' || proposed !== null

    let businessId = Number(claim.business_id ?? 0)
    if (!businessId && !proposed)
      return refusal('business_missing')

    if (businessId) {
      const current = await db.selectFrom('businesses')
        .where('id', '=', businessId)
        .where('deleted_at', 'is', null)
        .select(['id', 'name', 'is_claimed'])
        .executeTakeFirst() as { id: number, name: string, is_claimed: number | null } | undefined
      if (!current)
        return refusal('business_missing')
      if (ownership && Number(current.is_claimed ?? 0) === 1)
        return refusal('already_claimed', { name: current.name })
    }
    else if (proposed) {
      businessId = await createProposedListing(proposed)
    }

    await db.updateTable('claims')
      .set({ status: 'approved', decided_at: now, business_id: businessId, verification_token_hash: null } as never)
      .where('id', '=', Number(claimId))
      .execute()

    const safeWebsite = sanitizeWebsiteUrl(meta.website)

    if (meta.intent === 'remove_listing' && !proposed) {
      await db.updateTable('businesses')
        .set({ deleted_at: now } as never)
        .where('id', '=', businessId)
        .execute()
      return { ok: true }
    }

    if (meta.intent === 'update_info' && !proposed) {
      if (meta.phone || safeWebsite) {
        await db.updateTable('businesses')
          .set({
            ...(meta.phone ? { phone: meta.phone } : {}),
            ...(safeWebsite ? { website: safeWebsite } : {}),
          } as never)
          .where('id', '=', businessId)
          .execute()
      }
      return { ok: true }
    }

    // One owner per listing: anything else still waiting on it is moot now.
    await db.updateTable('claims')
      .set({ status: 'rejected', decided_at: now, verification_token_hash: null } as never)
      .where('business_id', '=', businessId)
      .where('status', '=', 'pending')
      .where('id', '!=', Number(claimId))
      .execute()

    const business = await db.selectFrom('businesses')
      .where('id', '=', businessId)
      .select(['id', 'name', 'type', 'team_id'])
      .executeTakeFirst() as { id: number, name: string, type?: string, team_id?: number | null } | undefined

    let teamId = Number(business?.team_id ?? 0)

    // Link the claimant's account only when that account has proven the address itself.
    const claimantEmail = String(claim.claimant_email ?? '').trim().toLowerCase()
    const userRows = claimantEmail
      ? await db.unsafe(
        'SELECT id FROM users WHERE LOWER(email) = ? AND email_verified_at IS NOT NULL AND email_verified_at != \'\' LIMIT 1',
        [claimantEmail],
      ).execute() as unknown as Array<{ id: number }>
      : []
    const user = userRows[0]

    if (user && business) {
      if (!teamId) {
        const teamUuid = crypto.randomUUID()
        const teamName = `${business.name} (#${business.id})`
        await db.insertInto('teams').values({
          uuid: teamUuid,
          name: teamName,
          description: `Claimed owner team for ${business.name}`,
          member_count: 1,
          status: 'active',
        } as never).executeTakeFirst()
        const createdTeam = await db.selectFrom('teams')
          .where('uuid', '=', teamUuid)
          .select(['id'])
          .executeTakeFirst() as { id: number } | undefined
        teamId = Number(createdTeam?.id ?? 0)
      }

      if (teamId) {
        const existingMembership = await db.selectFrom('team_members')
          .where('team_id', '=', teamId)
          .where('user_id', '=', Number(user.id))
          .select(['id'])
          .executeTakeFirst() as { id: number } | undefined
        if (!existingMembership) {
          await db.insertInto('team_members').values({
            uuid: crypto.randomUUID(),
            team_id: teamId,
            user_id: Number(user.id),
            role: 'owner',
            status: 'active',
          } as never).executeTakeFirst()
          await db.unsafe(
            'UPDATE teams SET member_count = (SELECT COUNT(*) FROM team_members WHERE team_id = ? AND status = \'active\') WHERE id = ?',
            [teamId, teamId],
          ).execute()
        }
      }

      // Grant merchant (or farmer for farm listings) RBAC role so `/manage` and `/kitchen` authorize.
      const targetRole = String(business.type ?? '') === 'farm' ? 'farmer' : 'merchant'
      try {
        await db.unsafe(
          'INSERT OR IGNORE INTO roles (name, guard_name, description) VALUES (?, \'web\', ?)',
          [targetRole, `${targetRole} operator role`],
        ).execute()
        const roleRow = await db.selectFrom('roles')
          .where('name', '=', targetRole)
          .select(['id'])
          .executeTakeFirst() as { id: number } | undefined
        if (roleRow) {
          await db.unsafe(
            'INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)',
            [Number(user.id), Number(roleRow.id)],
          ).execute()
        }
      }
      catch {
        // Lightweight test schemas without RBAC tables still complete team ownership cleanly.
      }
    }

    await db.updateTable('businesses')
      .set({
        is_claimed: 1,
        ...(teamId ? { team_id: teamId } : {}),
        ...(meta.phone ? { phone: meta.phone } : {}),
        ...(safeWebsite ? { website: safeWebsite } : {}),
      } as never)
      .where('id', '=', businessId)
      .execute()

    return { ok: true }
  }, sqliteWriteOptions())
}
