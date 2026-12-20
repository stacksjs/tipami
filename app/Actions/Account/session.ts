import { db } from '@stacksjs/database'
import { customerIdsForBuyer } from '../Visitor/identity'
import { savedCount } from '../Favorite/favorites'

/**
 * Who is signed in, and what they could sign in with.
 *
 * Guests can use a browser token. Signing in transfers their activity
 * to the account and the browser credential stops opening that history.
 */

export interface SocialButton {
  name: string
  label: string
  icon: string
  /** Whether clicking it would actually complete. */
  configured: boolean
}

/** The two we offer, in the order they belong in. */
const SOCIAL_PROVIDERS = [
  { name: 'google', label: 'Continue with Google', icon: 'i-hugeicons-google' },
  { name: 'apple', label: 'Continue with Apple', icon: 'i-hugeicons-apple' },
]

/**
 * The sign-in buttons, and which of them would work if somebody clicked.
 *
 * Both are always returned. Which providers a site offers is a fact about the
 * site, and a sign-in page that renders a different set of buttons depending
 * on which secrets happen to be present is one that looks broken in exactly
 * the deployment where something is: keys missing in production is the case
 * you most want to be able to see, and hiding the buttons hides it.
 *
 * `configured` is what the page needs to avoid the other failure - a live
 * button that hands somebody to an error page reading as this site's fault.
 * Rendered, plainly unavailable, and not clickable.
 */
export async function socialButtons(): Promise<SocialButton[]> {
  const configured = await configuredNames()

  return SOCIAL_PROVIDERS.map(provider => ({ ...provider, configured: configured.has(provider.name) }))
}

async function configuredNames(): Promise<Set<string>> {
  try {
    const { configuredSocialProviders } = await import('@stacksjs/socials')

    return new Set(configuredSocialProviders().map(provider => String(provider.name)))
  }
  catch {
    // The package is optional in some builds. Missing is the same outcome as
    // present with no keys: nothing here can be completed.
    return new Set()
  }
}

export interface AccountState {
  user: { id: number, name: string, email: string } | null
  providers: SocialButton[]
  /** How much of this browser's activity would follow them to an account. */
  carries: { saved: number, orders: number, reviews: number, shares: number }
}

export async function accountState(userId: number | null, visitorToken: unknown): Promise<AccountState> {
  const user = userId ? await userById(userId) : null

  return {
    user,
    providers: await socialButtons(),
    carries: await visitorActivity(visitorToken, user?.id),
  }
}

async function userById(id: number): Promise<{ id: number, name: string, email: string } | null> {
  const row = await db.selectFrom('users')
    .where('id', '=', Number(id))
    .select(['id', 'name', 'email'])
    .executeTakeFirst() as { id: number, name?: string, email?: string } | undefined

  if (!row)
    return null

  return { id: Number(row.id), name: String(row.name ?? ''), email: String(row.email ?? '') }
}

/**
 * What this browser has accumulated.
 *
 * Shown on the sign-in page so "create an account" is a proposition with a
 * number attached rather than an instruction. Somebody with nothing saved is
 * told plainly that there is nothing to keep yet.
 */
async function visitorActivity(visitorToken: unknown, userId?: number): Promise<{ saved: number, orders: number, reviews: number, shares: number }> {
  const buyerIds = await customerIdsForBuyer(visitorToken, userId)

  const tables = ['orders', 'business_reviews', 'csa_subscriptions'] as const
  if (buyerIds.length === 0)
    return { saved: 0, orders: 0, reviews: 0, shares: 0 }

  // Counted in the database, one statement for all three, instead of loading every id.
  const marks = buyerIds.map(() => '?').join(',')
  const [counts] = await db.unsafe(`SELECT ${tables.map(table => `(SELECT COUNT(*) FROM ${table} WHERE customer_id IN (${marks})) AS ${table}`).join(', ')}`,
    tables.flatMap(() => buyerIds)).execute() as unknown as Array<Record<(typeof tables)[number], number>>

  return {
    saved: await savedCount(visitorToken, userId),
    orders: Number(counts?.orders ?? 0),
    reviews: Number(counts?.business_reviews ?? 0),
    shares: Number(counts?.csa_subscriptions ?? 0),
  }
}
