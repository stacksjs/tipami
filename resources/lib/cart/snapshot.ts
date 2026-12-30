import { cartIsCurrent } from '@stacksjs/commerce/multi-cart'
import { hasPendingPlacement } from '../../../app/Shared/commerce-extensions'
import type { StoredBasket } from './core'

/** Pending receipts outlive drafts, even when their saved lines cannot be displayed. */
export function decodeBasket(raw: string): (StoredBasket & { businessName?: string, currency?: string, photo?: string }) | null {
  try {
    const stored = JSON.parse(raw)
    const pending = hasPendingPlacement(stored)
    if (!pending && (!cartIsCurrent(stored?.savedAt) || !Array.isArray(stored.lines)))
      return null

    const lines = Array.isArray(stored?.lines)
      ? stored.lines.filter((line: StoredBasket['lines'][number]) => Number.isSafeInteger(line?.productId)
        && line.productId > 0 && Number.isSafeInteger(line.quantity) && line.quantity > 0)
      : []
    return { ...stored, attemptPending: pending, lines }
  }
  catch {
    return null
  }
}
