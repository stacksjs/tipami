import type { MembershipPassBilling } from './membership-pass'
import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { getMarketplaceConfig } from '../Config/marketplace'
import { membershipPassBilling } from './membership-pass'

/**
 * The Co-op Pass as somebody reads it: what is on sale, and where their own
 * pass stands. Buying, confirming and cancelling are in `membership-pass.ts`.
 */

/** What can be bought right now. One plan: a month at a time. */
export interface MembershipOffer {
  billing: MembershipPassBilling
  currency: 'usd' | 'eur'
  monthlyCents: number
  minOrderCents: number
  serviceFeeDiscountPercent: number
}

export interface MembershipSummary {
  /** Null when no pass is on sale here. A pass somebody already has goes on either way. */
  offer: MembershipOffer | null
  pass: {
    /**
     * - `active`: it applies to orders.
     * - `renewing`: the paid month is over and Stripe has not said it renewed.
     * - `suspended`: Stripe could not collect the payment.
     */
    status: 'active' | 'renewing' | 'suspended'
    currency: string
    monthlyCents: number
    currentPeriodEnd: string | null
    /** It stops at `currentPeriodEnd` instead of renewing. */
    ends: boolean
    /** A free demo pass, with no subscription behind it. */
    demo: boolean
  } | null
}

/** The pass a page may advertise, or null when nobody could buy it. */
export async function membershipOffer(currency: string): Promise<MembershipOffer | null> {
  const { features, membershipPass } = await getMarketplaceConfig()
  const billing = membershipPassBilling()
  if (!features.membershipPass || !billing)
    return null
  const sold = currency.toLowerCase() === 'eur' ? 'eur' : 'usd'
  return {
    billing,
    currency: sold,
    monthlyCents: Number(membershipPass.monthlyCents[sold]),
    minOrderCents: membershipPass.minOrderCents,
    serviceFeeDiscountPercent: membershipPass.serviceFeeDiscountPercent,
  }
}

export async function membershipSummary(userId: number, currency: string, now = Date.now()): Promise<MembershipSummary> {
  const rows = await db.selectFrom('membership_passes')
    .select(['status', 'currency', 'monthly_cents', 'current_period_end', 'cancel_at_period_end', 'stripe_subscription_id'])
    .where('user_id', '=', userId).where('status', 'in', ['active', 'suspended'])
    .orderBy('id', 'desc').execute()

  const passes = rows.flatMap((row) => {
    const demo = !row.stripe_subscription_id
    const end = parseSqlDateTime(row.current_period_end)?.valueOf() ?? null
    const status = row.status === 'suspended'
      ? 'suspended' as const
      : end !== null && end > now ? 'active' as const : 'renewing' as const
    // A demo pass has nothing to renew it: past its end, it is over.
    if (demo && status !== 'active')
      return []
    return [{
      status,
      currency: String(row.currency),
      monthlyCents: Number(row.monthly_cents),
      currentPeriodEnd: end === null ? null : new Date(end).toISOString(),
      ends: demo || Number(row.cancel_at_period_end) === 1,
      demo,
    }]
  })

  return {
    offer: await membershipOffer(currency),
    pass: passes.find(pass => pass.status === 'active') ?? passes[0] ?? null,
  }
}
