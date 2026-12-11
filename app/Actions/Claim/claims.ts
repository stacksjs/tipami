import { db, sqliteWriteOptions } from '@stacksjs/database'
import { buildCustomRegion, countryDefaultsFor, regionBySlug, slugifyCityName } from '../Business/regions'

/**
 * Self-serve restaurant claiming and directory onboarding.
 *
 * Restaurant owners can:
 *   1. Search any listed place worldwide and submit a 60-second claim with
 *      their goal (manage listing, enable 0%-commission ordering, update
 *      details, or remove the listing), role, phone, and website.
 *   2. Add their restaurant directly if it is not yet listed, creating the
 *      listing and opening the claim in one transaction.
 *   3. Fast-track verification when their email domain matches the restaurant's
 *      website domain.
 *   4. Receive automatic owner team access to `/manage` when approved if they
 *      hold a Tipami account under the claimant email.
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
const ALLOWED_TYPES = new Set(['restaurant', 'cafe', 'bakery', 'bar', 'home_kitchen', 'farm', 'grocery'])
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
  domainVerified: boolean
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

export function decodeClaimMessage(raw: string): { meta: ClaimMeta, body: string } {
  const fallback: ClaimMeta = {
    intent: 'claim_manage',
    role: 'owner',
    phone: '',
    website: '',
    domainVerified: false,
  }
  if (!raw.startsWith(META_PREFIX))
    return { meta: fallback, body: raw }
  const end = raw.indexOf(META_SUFFIX)
  if (end === -1)
    return { meta: fallback, body: raw }
  try {
    const parsed = JSON.parse(raw.slice(META_PREFIX.length, end)) as Partial<ClaimMeta>
    return {
      meta: {
        intent: normalizeIntent(parsed.intent),
        role: normalizeRole(parsed.role),
        phone: String(parsed.phone ?? '').trim(),
        website: String(parsed.website ?? '').trim(),
        domainVerified: Boolean(parsed.domainVerified),
      },
      body: raw.slice(end + META_SUFFIX.length).trim(),
    }
  }
  catch {
    return { meta: fallback, body: raw }
  }
}

export function formatClaimReference(claimId: number): string {
  return `CLM-${String(Math.max(1, claimId)).padStart(5, '0')}`
}

export async function submitClaim(input: ClaimInput): Promise<{
  ok: boolean
  claimId?: number
  referenceCode?: string
  domainVerified?: boolean
  intent?: ClaimIntent
  businessName?: string
  businessSlug?: string
  reason?: string
}> {
  return await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('businesses.slug', '=', String(input.businessSlug))
      .where('businesses.deleted_at', 'is', null)
      .leftJoin('listing_merges', 'listing_merges.source_business_id', '=', 'businesses.id')
      .where('listing_merges.id', 'is', null)
      .select(['businesses.id as id', 'businesses.name as name', 'businesses.slug as slug', 'businesses.is_partner as is_partner', 'businesses.is_claimed as is_claimed', 'businesses.website as website'])
      .executeTakeFirst() as { id: number, name: string, slug: string, is_partner: number, is_claimed?: number, website?: string | null } | undefined

    if (!business)
      return { ok: false, reason: 'That business is not listed.' }

    if (Number(business.is_partner) === 1)
      return { ok: false, reason: `${business.name} is already an active Tipami partner.` }

    const name = String(input.claimantName ?? '').trim().slice(0, 120)
    const email = String(input.claimantEmail ?? '').trim().slice(0, 200)
    const message = String(input.message ?? '').trim().slice(0, 1800)
    const role = normalizeRole(input.role)
    const intent = normalizeIntent(input.intent)
    const phone = String(input.phone ?? '').trim().slice(0, 40)
    const website = sanitizeWebsiteUrl(input.website)

    if (Number(business.is_claimed ?? 0) === 1 && (intent === 'claim_manage' || intent === 'claim_orders'))
      return { ok: false, reason: `${business.name} has already been claimed by its owner.` }

    if (name.length < 2)
      return { ok: false, reason: 'A name, please.' }

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      return { ok: false, reason: 'That does not look like an email address.' }

    const pending = await db.selectFrom('claims')
      .where('business_id', '=', Number(business.id))
      .where('status', '=', 'pending')
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (pending)
      return { ok: false, reason: 'Somebody has already asked about this listing and it is being looked at.' }

    // Only check domain match against the existing authoritative business.website, never claimant-supplied website.
    const domainVerified = emailMatchesBusinessDomain(email, business.website)
    const encodedMessage = encodeClaimMessage({ intent, role, phone, website, domainVerified }, message)

    await db.insertInto('claims').values({
      uuid: crypto.randomUUID(),
      business_id: Number(business.id),
      status: 'pending',
      claimant_name: name,
      claimant_email: email,
      message: encodedMessage,
      decided_at: null,
    } as never).executeTakeFirst()

    const created = await db.selectFrom('claims')
      .where('business_id', '=', Number(business.id))
      .orderBy('id', 'desc')
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    const claimId = Number(created?.id ?? 0)
    return {
      ok: true,
      claimId,
      referenceCode: formatClaimReference(claimId),
      domainVerified,
      intent,
      businessName: business.name,
      businessSlug: business.slug,
    }
  }, sqliteWriteOptions())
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
        WHERE c.business_id = b.id AND c.status = 'pending'
      ) AS has_pending_claim
    FROM businesses b
    LEFT JOIN listing_merges lm ON lm.source_business_id = b.id
    WHERE b.deleted_at IS NULL
      AND (? = 1 OR b.is_partner = 0)
      AND lm.id IS NULL
      AND (
        LOWER(b.name) LIKE ? ESCAPE '\\'
        OR LOWER(b.city) LIKE ? ESCAPE '\\'
        OR LOWER(COALESCE(b.address, '')) LIKE ? ESCAPE '\\'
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
    address: String(row.address ?? ''),
    city: String(row.city ?? ''),
    website: String(row.website ?? ''),
    isPartner: Number(row.is_partner) === 1,
    isClaimed: Number(row.is_claimed ?? 0) === 1,
    hasPendingClaim: Number(row.has_pending_claim ?? 0) === 1,
  }))
}

/**
 * Add an unlisted restaurant anywhere in the world and immediately submit its
 * owner claim in one atomic step.
 */
export async function submitNewBusinessAndClaim(input: NewBusinessClaimInput): Promise<{
  ok: boolean
  claimId?: number
  referenceCode?: string
  businessSlug?: string
  businessName?: string
  domainVerified?: boolean
  reason?: string
}> {
  const businessName = String(input.businessName ?? '').trim().slice(0, 100)
  const rawType = String(input.businessType ?? 'restaurant').trim().toLowerCase()
  const type = ALLOWED_TYPES.has(rawType) ? rawType : 'restaurant'
  const cuisine = String(input.cuisine ?? '').trim().slice(0, 120)
  const address = String(input.address ?? '').trim().slice(0, 240)
  const city = String(input.city ?? '').trim().slice(0, 100)
  const postalCode = String(input.postalCode ?? '').trim().slice(0, 30)
  const claimantName = String(input.claimantName ?? '').trim().slice(0, 120)
  const claimantEmail = String(input.claimantEmail ?? '').trim().slice(0, 200)
  const phone = String(input.phone ?? '').trim().slice(0, 40)
  const website = sanitizeWebsiteUrl(input.website)
  const role = normalizeRole(input.role)
  const intent = normalizeIntent(input.intent || 'claim_orders')
  const message = String(input.message ?? '').trim().slice(0, 1600)

  if (businessName.length < 2)
    return { ok: false, reason: 'Please enter your restaurant or business name.' }
  if (city.length < 2)
    return { ok: false, reason: 'Please enter the city where your business is located.' }
  if (claimantName.length < 2)
    return { ok: false, reason: 'Please enter your name.' }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(claimantEmail))
    return { ok: false, reason: 'That does not look like an email address.' }

  const defaults = countryDefaultsFor(input.countryCode)
  const rawLat = Number(input.latitude)
  const rawLng = Number(input.longitude)
  const hasCoords = input.latitude !== undefined && input.longitude !== undefined
    && Number.isFinite(rawLat) && Number.isFinite(rawLng)
    && rawLat >= -90 && rawLat <= 90 && rawLng >= -180 && rawLng <= 180
    && (rawLat !== 0 || rawLng !== 0)
  const cityPreset = !hasCoords ? regionBySlug(slugifyCityName(city)) : undefined
  const lat = hasCoords ? rawLat : (cityPreset?.latitude ?? 0)
  const lng = hasCoords ? rawLng : (cityPreset?.longitude ?? 0)
  const customRegion = buildCustomRegion({
    name: city,
    countryCode: defaults.countryCode,
    latitude: lat,
    longitude: lng,
  })

  return await db.transaction(async () => {
    // Reuse an existing market if available, otherwise create one cleanly for this city/country.
    let marketRow = await db.selectFrom('markets')
      .where('slug', '=', customRegion.market)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (!marketRow) {
      const marketLocale = defaults.locale === 'de' || defaults.locale === 'nl' ? defaults.locale : 'en'
      await db.insertInto('markets').values({
        uuid: crypto.randomUUID(),
        slug: customRegion.market,
        name: city,
        city,
        country_code: defaults.countryCode,
        currency: defaults.currency,
        timezone: defaults.timezone,
        locale: marketLocale,
        tax_mode: defaults.currency === 'eur' ? 'inclusive' : 'exclusive',
        default_tax_rate: defaults.currency === 'eur' ? 19 : 9.5,
        center_latitude: lat,
        center_longitude: lng,
        is_active: 1,
      } as never).executeTakeFirst()
      marketRow = await db.selectFrom('markets')
        .where('slug', '=', customRegion.market)
        .select(['id'])
        .executeTakeFirst() as { id: number } | undefined
    }

    const baseSlug = `${slugifyCityName(city)}-${slugifyCityName(businessName)}`.slice(0, 60)
    let slug = baseSlug
    let suffix = 2
    while (await db.selectFrom('businesses').where('slug', '=', slug).select(['id']).executeTakeFirst()) {
      slug = `${baseSlug.slice(0, 54)}-${suffix++}`
    }

    await db.insertInto('businesses').values({
      uuid: crypto.randomUUID(),
      name: businessName,
      slug,
      type,
      cuisine,
      description: '',
      address: address || city,
      city,
      postal_code: postalCode || null,
      latitude: lat,
      longitude: lng,
      phone: phone || null,
      website: website || null,
      price_tier: 2,
      is_partner: 0,
      is_claimed: 0,
      offers_delivery: 0,
      offers_pickup: 0,
      offers_dine_in: 1,
      offers_shop: 0,
      source: 'curated',
      source_name: businessName,
      market_id: Number(marketRow?.id ?? 1),
    } as never).executeTakeFirst()

    const createdBiz = await db.selectFrom('businesses')
      .where('slug', '=', slug)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    const businessId = Number(createdBiz?.id ?? 0)
    const domainVerified = emailMatchesBusinessDomain(claimantEmail, website)
    const encodedMessage = encodeClaimMessage({ intent, role, phone, website, domainVerified }, message || 'Submitted new business listing for claiming.')

    await db.insertInto('claims').values({
      uuid: crypto.randomUUID(),
      business_id: businessId,
      status: 'pending',
      claimant_name: claimantName,
      claimant_email: claimantEmail,
      message: encodedMessage,
      decided_at: null,
    } as never).executeTakeFirst()

    const createdClaim = await db.selectFrom('claims')
      .where('business_id', '=', businessId)
      .orderBy('id', 'desc')
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    const claimId = Number(createdClaim?.id ?? 0)
    return {
      ok: true,
      claimId,
      referenceCode: formatClaimReference(claimId),
      businessSlug: slug,
      businessName,
      domainVerified,
    }
  }, sqliteWriteOptions())
}

export interface ClaimRow {
  id: number
  referenceCode: string
  status: string
  businessSlug: string
  businessName: string
  businessCity: string
  claimantName: string
  claimantEmail: string
  role: ClaimRole
  intent: ClaimIntent
  phone: string
  website: string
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
    const id = Number(row.id)
    return {
      id,
      referenceCode: formatClaimReference(id),
      status: String(row.status),
      businessSlug: String(row.business_slug ?? ''),
      businessName: String(row.business_name ?? ''),
      businessCity: String(row.business_city ?? ''),
      claimantName: String(row.claimant_name ?? ''),
      claimantEmail: String(row.claimant_email ?? ''),
      role: decoded.meta.role,
      intent: decoded.meta.intent,
      phone: decoded.meta.phone,
      website: decoded.meta.website,
      domainVerified: decoded.meta.domainVerified,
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
 * - Approving an ownership claim marks `is_claimed = 1` and, if the claimant
 *   already has a Tipami account under `claimant_email`, links them to the
 *   business's team as an active owner and grants the `merchant` (or `farmer`)
 *   RBAC role so they can immediately access `/manage` and `/kitchen`.
 */
export async function decideClaim(claimId: number, decision: 'approved' | 'rejected'): Promise<{ ok: boolean, reason?: string }> {
  if (!['approved', 'rejected'].includes(decision))
    return { ok: false, reason: 'A claim is approved or rejected.' }

  return await db.transaction(async () => {
    const claim = await db.selectFrom('claims')
      .where('id', '=', Number(claimId))
      .select(['id', 'status', 'business_id', 'claimant_email', 'message'])
      .executeTakeFirst() as { id: number, status: string, business_id: number, claimant_email?: string, message?: string } | undefined

    if (!claim)
      return { ok: false, reason: 'No such claim.' }

    if (claim.status !== 'pending')
      return { ok: false, reason: `That claim was already ${claim.status}.` }

    const nowIso = new Date().toISOString()
    await db.updateTable('claims')
      .set({ status: decision, decided_at: nowIso } as never)
      .where('id', '=', Number(claimId))
      .execute()

    if (decision === 'approved') {
      const { meta } = decodeClaimMessage(String(claim.message ?? ''))
      const businessId = Number(claim.business_id)
      const safeWebsite = sanitizeWebsiteUrl(meta.website)

      if (meta.intent === 'remove_listing') {
        await db.updateTable('businesses')
          .set({ deleted_at: nowIso } as never)
          .where('id', '=', businessId)
          .execute()
        return { ok: true }
      }

      if (meta.intent === 'update_info') {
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

      const business = await db.selectFrom('businesses')
        .where('id', '=', businessId)
        .select(['id', 'name', 'type', 'team_id'])
        .executeTakeFirst() as { id: number, name: string, type?: string, team_id?: number | null } | undefined

      let teamId = Number(business?.team_id ?? 0)

      // Link the claimant's existing Tipami account as owner if they have signed up.
      const claimantEmail = String(claim.claimant_email ?? '').trim().toLowerCase()
      const userRows = claimantEmail
        ? await db.unsafe('SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1', [claimantEmail]).execute() as unknown as Array<{ id: number }>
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
    }

    return { ok: true }
  }, sqliteWriteOptions())
}
