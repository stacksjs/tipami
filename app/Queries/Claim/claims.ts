import { executeSql, sql } from '@stacksjs/database/runtime'

export function recentClaimEmails(domain: string, since: string) {
  const suffix = `%@${domain.replace(/[\\%_]/g, ch => `\\${ch}`)}`
  return executeSql<{ claimant_email: string }>(sql`
    SELECT claimant_email FROM claims
    WHERE julianday(verification_sent_at) > julianday(${since}) AND LOWER(claimant_email) LIKE ${suffix} ESCAPE '\\'
  `)
}

export function closeUnconfirmed(now: string, cutoff: string) {
  return executeSql<{ id: number }>(sql`
    UPDATE claims SET status = 'rejected', decided_at = ${now}, verification_token_hash = NULL
    WHERE status = 'pending' AND COALESCE(email_verified_at, '') = '' AND verification_token_hash IS NOT NULL
      AND julianday(verification_sent_at) < julianday(${cutoff})
    RETURNING id
  `)
}

export function searchListings(q: string, includePartners: boolean, limit: number) {
  const escaped = q.replace(/[\\%_]/g, ch => `\\${ch}`)
  const pattern = `%${escaped}%`
  const prefixPattern = `${escaped}%`
  return executeSql(sql`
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
      AND (${Number(includePartners)} = 1 OR b.is_partner = 0)
      AND lm.id IS NULL
      AND (
        LOWER(b.name) LIKE ${pattern} ESCAPE '\\'
        OR LOWER(b.city) LIKE ${pattern} ESCAPE '\\'
        OR (b.type != 'home_kitchen' AND LOWER(COALESCE(b.address, '')) LIKE ${pattern} ESCAPE '\\')
        OR LOWER(COALESCE(b.cuisine, '')) LIKE ${pattern} ESCAPE '\\'
      )
    ORDER BY
      CASE WHEN LOWER(b.name) LIKE ${prefixPattern} ESCAPE '\\' THEN 0 ELSE 1 END,
      b.is_claimed ASC,
      b.name ASC
    LIMIT ${limit}
  `)
}

export function claimQueue(status?: string) {
  const whereClause = status ? sql`WHERE c.status = ${status}` : sql``
  return executeSql(sql`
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
  `)
}

export async function verifiedClaimant(email: string) {
  const [user] = await executeSql<{ id: number }>(sql`
    SELECT id FROM users WHERE LOWER(email) = ${email} AND email_verified_at IS NOT NULL AND email_verified_at != '' LIMIT 1
  `)
  return user
}

export function recountMembers(teamId: number) {
  return executeSql(sql`
    UPDATE teams SET member_count = (SELECT COUNT(*) FROM team_members WHERE team_id = ${teamId} AND status = 'active')
    WHERE id = ${teamId}
  `)
}

export async function grantOperatorRole(userId: number, role: 'farmer' | 'merchant') {
  await executeSql(sql`
    INSERT OR IGNORE INTO roles (name, guard_name, description) VALUES (${role}, 'web', ${`${role} operator role`})
  `)
  await executeSql(sql`
    INSERT OR IGNORE INTO user_roles (user_id, role_id)
    SELECT ${userId}, id FROM roles WHERE name = ${role} LIMIT 1
  `)
}
