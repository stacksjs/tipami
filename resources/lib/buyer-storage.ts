import { storageKey } from './storage-keys'

/**
 * Where everything a buyer keeps on a device is stored, and under whose name.
 *
 * Before this module, each screen built its own key: `tipami.carts.index:` in
 * four places, the checkout and rescue records in two, recent searches under
 * one unscoped name every account on the phone shared. One typo or one
 * missing scope and a basket count, a search history or a basket showed for
 * the wrong person. Every record a buyer owns is named here.
 *
 * In the app (Craft's secure storage) a record is named after the server
 * origin and the buyer's scope (`buyer.scope` from `bindSession()`: the
 * signed-in account, else the guest visitor), so a second account on the
 * same phone, or a staging host in the same shell, reads none of it. Sign-out
 * clears the secure store (`clearSecureStorage`), and records with a lifetime
 * are swept by `native-secure-keys.ts`.
 *
 * In a browser the session is an HttpOnly cookie the page cannot read, so
 * the browser profile is the owner: a guest's basket is still theirs after
 * they sign in. Signing out forgets every `tipami.` record but the display
 * preferences (`forgetBrowserBuyer` in `functions/session.ts`).
 */

/** A buyer as the native API binds one. Only its scope names records. */
export interface BuyerScope { scope: string }

/** Every secure-storage record one buyer owns on one server. */
export function nativeBuyerKeys(origin: string, buyer: BuyerScope) {
  const owner = `${origin}:${buyer.scope}`
  return {
    /** The basket, submitted placement and checkout attempt at one restaurant. */
    checkout: (slug: string) => `tipami.checkout:${owner}:${slug}`,
    /** The list of restaurants with a basket, for the Carts tab and the badge. */
    cartIndex: `tipami.carts.index:${owner}`,
    /** A rescue bag reservation's idempotency key. */
    rescue: (bagId: number) => `tipami.rescue:${owner}:${bagId}`,
    /** A system-browser payment's way back into the app. */
    paymentReturn: (ref: string) => `tipami.payment-return:${owner}:${ref}`,
    /** The checkout a browser payment belongs to, for Android's lost callbacks. */
    browserCheckout: `tipami.pending-browser-checkout:${owner}`,
    /** What this buyer searched for lately. */
    recentSearches: `tipami.recent-searches:${owner}`,
  }
}

/**
 * The key recent searches were kept under before they had an owner. Read by
 * no one: the Search screen deletes it, since it cannot tell whose it was.
 */
export const UNOWNED_NATIVE_RECENT_SEARCHES = 'tipami.native.recent_searches'

/** One restaurant in a buyer's cart index. */
export interface NativeCartIndexEntry {
  slug: string
  savedAt: number
  itemCount: number
  subtotalCents: number
  lineSummary?: string
}

type SecureReader = { get?: (key: string) => unknown } | undefined

/** The restaurants where this buyer has a basket, most recent first. Unreadable or empty entries are left out. */
export async function readNativeCartIndex(store: SecureReader, origin: string, buyer: BuyerScope): Promise<NativeCartIndexEntry[]> {
  try {
    const raw = await store?.get?.(nativeBuyerKeys(origin, buyer).cartIndex)
    const list = typeof raw === 'string' && raw ? JSON.parse(raw) : []
    if (!Array.isArray(list))
      return []
    return list
      .filter(entry => entry && typeof entry.slug === 'string' && entry.slug && Number(entry.itemCount) > 0)
      .map(entry => ({
        slug: entry.slug,
        savedAt: Number(entry.savedAt) || 0,
        itemCount: Number(entry.itemCount),
        subtotalCents: Math.max(0, Number(entry.subtotalCents) || 0),
        ...(typeof entry.lineSummary === 'string' ? { lineSummary: entry.lineSummary } : {}),
      }))
  }
  catch {
    return []
  }
}

/** Every browser basket's key starts with this; what follows is the restaurant's slug. */
export const BROWSER_CART_PREFIX = storageKey('cart.')

/** A basket at one restaurant in this browser, or one table tab's own basket there. */
export function browserCartKey(slug: string, tab?: string): string {
  return tab ? `${BROWSER_CART_PREFIX}${slug}.tab.${tab}` : BROWSER_CART_PREFIX + slug
}

/** The restaurant a browser basket key belongs to, or null for a table tab's basket or another record. */
export function browserCartSlug(key: string): string | null {
  if (!key.startsWith(BROWSER_CART_PREFIX))
    return null
  const slug = key.slice(BROWSER_CART_PREFIX.length)
  return slug && !slug.includes('.tab.') ? slug : null
}

/** What this browser searched for lately. */
export const BROWSER_RECENT_SEARCHES = storageKey('recent-searches')
