import { executeSql, sql } from '@stacksjs/database/runtime'

export function businessForReferral(slug: string) {
  return executeSql<{ id: number, slug: string, name: string, currency: string }>(sql`
    SELECT b.id, b.slug, b.name, COALESCE(m.currency, 'usd') AS currency
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.slug = ${slug} AND b.deleted_at IS NULL
    LIMIT 1
  `)
}

export function referralByCode(code: string) {
  return executeSql<{
    id: number
    referrer_business_id: number
    bonus_cents: number
    currency: string
    status: string
  }>(sql`
    SELECT id, referrer_business_id, bonus_cents, currency, status FROM merchant_referrals WHERE UPPER(code) = ${code} LIMIT 1
  `)
}
