/**
 * Inspects Tipami's local basket storage (`tipami.cart.<slug>`) so the sticky
 * header, multi-store Carts page, and Search Hub all see live multi-merchant
 * cart counts and subtotals from any page.
 */
import type { ReorderCart } from '../../app/Actions/Order/reorder'
import type { MerchantCartSnapshot, MerchantCartSummary } from '../../app/Shared/commerce-extensions'
import { summarizeMerchantCarts, totalCartItemCount } from '../../app/Shared/commerce-extensions'
import { BROWSER_RECENT_SEARCHES, browserCartKey, browserCartSlug } from '../lib/buyer-storage'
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

/** Read and summarize every non-empty, non-expired merchant cart stored locally. */
export function readAllActiveCarts(): MerchantCartSummary[] {
  try {
    const storage = globalThis.localStorage
    if (!storage)
      return []

    const snapshots: MerchantCartSnapshot[] = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      // A table tab's basket belongs to that table, not to the Carts list.
      const slug = key ? browserCartSlug(key) : null
      if (!key || !slug)
        continue
      const raw = storage.getItem(key)
      if (!raw)
        continue
      const parsed = JSON.parse(raw) as {
        savedAt?: number
        businessName?: string
        photo?: string
        currency?: string
        lines?: Array<{ productId?: number, name?: string, quantity?: number, unitCents?: number }>
      } | null
      const lines = Array.isArray(parsed?.lines) ? parsed.lines : []
      snapshots.push({
        slug,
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

    return summarizeMerchantCarts(snapshots)
  }
  catch {
    return []
  }
}

/** Read the raw stored cart JSON for one merchant (used to support 1-tap Undo after removal). */
export function readStoredCartRaw(slug: string): string | null {
  try {
    return globalThis.localStorage?.getItem(browserCartKey(slug)) ?? null
  }
  catch {
    return null
  }
}

/** Restore a previously removed merchant cart snapshot and notify listeners. */
export function restoreStoredCartRaw(slug: string, rawJson: string): void {
  try {
    if (!slug || !rawJson)
      return
    globalThis.localStorage?.setItem(browserCartKey(slug), rawJson)
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
  }
  catch {}
}

/** Remove one merchant's stored cart and notify listeners. */
export function removeStoredCart(slug: string): void {
  try {
    globalThis.localStorage?.removeItem(browserCartKey(slug))
    globalThis.dispatchEvent?.(new CustomEvent(CART_CHANGED))
  }
  catch {}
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
    if (existing?.attemptPending && existing.placementKey)
      return 'pending'

    storage.setItem(key, JSON.stringify({
      savedAt: Date.now(),
      businessName: cart.businessName,
      currency: cart.currency,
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
    storeCount: carts.length,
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
  onClose: () => void,
): () => void {
  const onClick = (event: MouseEvent) => {
    const target = event.target as Element | null
    if (!target)
      return
    for (const selector of selectors) {
      if (target.closest?.(selector))
        return
    }
    onClose()
  }
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape')
      onClose()
  }
  globalThis.addEventListener?.('click', onClick)
  globalThis.addEventListener?.('keydown', onKeydown)
  return () => {
    globalThis.removeEventListener?.('click', onClick)
    globalThis.removeEventListener?.('keydown', onKeydown)
  }
}
