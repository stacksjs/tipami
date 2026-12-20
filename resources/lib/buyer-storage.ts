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
  recovery?: true
}

type SecureReader = { get?: (key: string) => unknown } | undefined

/** The restaurants where this buyer has a basket, most recent first. Unreadable or empty entries are left out. */
export async function readNativeCartIndex(store: SecureReader, origin: string, buyer: BuyerScope, options: { strict?: boolean } = {}): Promise<NativeCartIndexEntry[]> {
  try {
    if (!store?.get)
      throw new Error('Cart storage unavailable')
    const raw = await store.get(nativeBuyerKeys(origin, buyer).cartIndex)
    const list = typeof raw === 'string' && raw ? JSON.parse(raw) : []
    if (!Array.isArray(list))
      throw new Error('Invalid cart index')
    return list
      .filter(entry => entry && typeof entry.slug === 'string' && entry.slug && (Number(entry.itemCount) > 0 || (entry.itemCount === 0 && entry.recovery === true)))
      .map(entry => ({
        slug: entry.slug,
        ...(entry.recovery === true ? { recovery: true as const } : {}),
        savedAt: Number(entry.savedAt) || 0,
        itemCount: Number(entry.itemCount),
        subtotalCents: Math.max(0, Number(entry.subtotalCents) || 0),
        ...(typeof entry.lineSummary === 'string' ? { lineSummary: entry.lineSummary } : {}),
      }))
  }
  catch (error) {
    // Checkout and Carts must distinguish unavailable storage from an empty index.
    if (options.strict)
      throw error
    return []
  }
}

/** Every browser basket's key starts with this; what follows is the restaurant's slug. */
export const BROWSER_CART_PREFIX = storageKey('cart.')

/** A basket at one restaurant in this browser, or one table tab's own basket there. */
export function browserCartKey(slug: string, tab?: string): string {
  return tab ? `${BROWSER_CART_PREFIX}${slug}.tab.${tab}` : BROWSER_CART_PREFIX + slug
}

/** Keep each table round separate while routing both kinds of basket to the restaurant. */
export function browserCartIdentity(key: string): { slug: string, storageKey: string, tabId: number | null } | null {
  if (!key.startsWith(BROWSER_CART_PREFIX))
    return null
  const storageKey = key.slice(BROWSER_CART_PREFIX.length)
  const [slug, tab, ...extra] = storageKey.split('.tab.')
  if (!slug || extra.length)
    return null
  if (tab === undefined)
    return { slug, storageKey, tabId: null }
  if (!/^[1-9]\d*$/.test(tab) || !Number.isSafeInteger(Number(tab)))
    return null
  return { slug, storageKey, tabId: Number(tab) }
}

/** What this browser searched for lately. */
export const BROWSER_RECENT_SEARCHES = storageKey('recent-searches')
