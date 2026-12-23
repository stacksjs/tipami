/**
 * Inspects Tipami's local basket storage (`tipami.cart.<slug>`) so the sticky
 * header, multi-store Carts page, and Search Hub all see live multi-merchant
 * cart counts and subtotals from any page.
 */
import type { ReorderCart } from '../../app/Actions/Order/reorder'
import type { MerchantCartSnapshot, MerchantCartSummary } from '../../app/Shared/commerce-extensions'
import { hasPendingPlacement, summarizeMerchantCarts, totalCartItemCount } from '../../app/Shared/commerce-extensions'
import { BROWSER_RECENT_SEARCHES, browserCartKey, browserCartIdentity } from '../lib/buyer-storage'
import { placePath } from './activity'

export const CART_CHANGED = 'tipami:cart-changed'

const RECENT_SEARCHES_KEY = BROWSER_RECENT_SEARCHES
const MAX_RECENT_SEARCHES = 8

export function readRecentSearches(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_SEARCHES_KEY)
    if (!raw)
      return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed))
      return []
    return parsed
      .map(item => String(item ?? '').trim())
      .filter(Boolean)
      .slice(0, MAX_RECENT_SEARCHES)
  }
  catch {
    return []
  }
}

export function saveRecentSearch(query: string): string[] {
  const clean = String(query ?? '').trim().slice(0, 80)
  const existing = readRecentSearches()
  if (!clean)
    return existing
  const next = [clean, ...existing.filter(item => item.toLowerCase() !== clean.toLowerCase())].slice(0, MAX_RECENT_SEARCHES)
  try {
    globalThis.localStorage?.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next))
  }
  catch {}
  return next
}

export function removeRecentSearch(query: string): string[] {
  const target = String(query ?? '').trim().toLowerCase()
  const next = readRecentSearches().filter(item => item.toLowerCase() !== target)
  try {
    globalThis.localStorage?.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next))
  }
  catch {}
  return next
}

export function clearRecentSearches(): string[] {
  try {
    globalThis.localStorage?.removeItem(RECENT_SEARCHES_KEY)
  }
  catch {}
  return []
}

export function navigateClient(href: string): void {
  if (!href)
    return
  globalThis.location?.assign?.(href)
}

export interface ActiveCartBadge {
  slug: string
  count: number
  storeCount: number
}

export interface ActiveCart extends MerchantCartSummary {
  storageKey: string
  tabId: number | null
}

/** Read and summarize active baskets and pending attempts, including those awaiting a receipt without any lines. */
export function readAllActiveCarts(): ActiveCart[] {
  try {
    const storage = globalThis.localStorage
    if (!storage)
      return []

    const snapshots: MerchantCartSnapshot[] = []
    const identities = new Map<string, NonNullable<ReturnType<typeof browserCartIdentity>>>()
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      const identity = key ? browserCartIdentity(key) : null
      if (!key || !identity)
        continue
      const slug = identity.storageKey
      identities.set(slug, identity)
      const raw = storage.getItem(key)
      if (!raw)
        continue
      let parsed: {
        fulfilment?: 'delivery' | 'pickup'
        attemptPending?: boolean
        placementKey?: string
        savedAt?: number
        businessName?: string
        photo?: string
        currency?: string
        lines?: Array<{ productId?: number, name?: string, quantity?: number, unitCents?: number }>
      } | null
      try {
        parsed = JSON.parse(raw)
      }
      catch {
        continue
      }
      const lines = Array.isArray(parsed?.lines) ? parsed.lines : []
      snapshots.push({
        slug,
        fulfilment: parsed?.fulfilment,
        attemptPending: hasPendingPlacement(parsed),
        businessName: parsed?.businessName,
        photo: parsed?.photo,
        currency: parsed?.currency,
        savedAt: Number(parsed?.savedAt ?? Date.now()),
        lines: lines.map(item => ({
          productId: Number(item?.productId ?? 0),
          name: typeof item?.name === 'string' ? item.name : '',
          quantity: Number(item?.quantity ?? 0),
          unitCents: Number(item?.unitCents ?? 0),
        })),
      })
    }

    return summarizeMerchantCarts(snapshots).map(cart => ({ ...cart, ...identities.get(cart.slug)! }))
  }
  catch {
    return []
  }
}

// Recheck storage when the buyer acts. Another tab can change the basket
// after this page renders, including while the Undo notice is visible.
export function restoreStoredCartRaw(slug: string, rawJson: string): boolean {
  try {
    const storage = globalThis.localStorage
    const key = browserCartKey(slug)
    if (!slug || !rawJson || !storage || storage.getItem(key) !== null)
      return false
    storage.setItem(key, rawJson)
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
    return true
  }
  catch {
    return false
  }
}

/** Return the actual removed snapshot for Undo, or null if nothing was removed. */
export function removeStoredCart(slug: string): string | null {
  try {
    const storage = globalThis.localStorage
    const key = browserCartKey(slug)
    const raw = storage?.getItem(key)
    if (!raw || hasPendingPlacement(JSON.parse(raw)))
      return null
    storage.removeItem(key)
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
    return raw
  }
  catch {
    return null
  }
}

/** Stage the server-rebuilt basket, then open the merchant’s checkout drawer. */
export function openReorderBasket(cart: ReorderCart): 'opened' | 'pending' | 'failed' {
  if (!cart?.businessSlug || !Array.isArray(cart.lines) || cart.lines.length === 0)
    return 'failed'

  try {
    const storage = globalThis.localStorage
    if (!storage)
      return 'failed'

    const key = browserCartKey(cart.businessSlug)
    const existing = JSON.parse(storage.getItem(key) ?? 'null')
    if (hasPendingPlacement(existing))
      return 'pending'

    storage.setItem(key, JSON.stringify({
      savedAt: Date.now(),
      businessName: cart.businessName,
      currency: cart.currency,
      fulfilment: cart.fulfilment,
      reorderUnavailable: cart.unavailableItems?.map(item => item.name) ?? [],
      lines: cart.lines.map(line => ({
        productId: line.productId,
        name: line.name,
        unitCents: line.unitPriceCents,
        quantity: line.quantity,
        modifierIds: line.modifierIds,
        labels: line.modifierNames,
        notes: line.notes,
      })),
    }))
  }
  catch {
    return 'failed'
  }

  globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
  navigateClient(`${placePath(cart.businessSlug)}?openCart=1#menu`)
  return 'opened'
}

export function readActiveCartBadge(): ActiveCartBadge | null {
  const carts = readAllActiveCarts()
  if (carts.length === 0)
    return null
  return {
    slug: carts[0]!.slug,
    count: totalCartItemCount(carts),
    storeCount: new Set(carts.map(cart => cart.slug)).size,
  }
}

export function readTotalCartItemCount(): number {
  return totalCartItemCount(readAllActiveCarts())
}

export function bindSearchShortcut(onFocus: () => void): () => void {
  const handler = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null
    const tag = target?.tagName?.toLowerCase() ?? ''
    const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable)
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      onFocus()
      return
    }
    if (!isEditable && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === '/') {
      event.preventDefault()
      onFocus()
    }
  }
  globalThis.addEventListener?.('keydown', handler)
  return () => globalThis.removeEventListener?.('keydown', handler)
}

export function focusHeaderSearch(): boolean {
  const input = globalThis.document?.querySelector?.('.storefront-header-search input[type="search"]') as HTMLInputElement | null
  if (!input)
    return false
  input.focus()
  input.select?.()
  return true
}

export function bindEscapeOrOutsideClose(
  selectors: string[],
  onClose: (byKey: boolean) => void,
): () => void {
  const onClick = (event: MouseEvent) => {
    const target = event.target as Element | null
    if (!target)
      return
    for (const selector of selectors) {
      if (target.closest?.(selector))
        return
    }
    onClose(false)
  }
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape')
      onClose(true)
  }
  globalThis.addEventListener?.('click', onClick)
  globalThis.addEventListener?.('keydown', onKeydown)
  return () => {
    globalThis.removeEventListener?.('click', onClick)
    globalThis.removeEventListener?.('keydown', onKeydown)
  }
}
