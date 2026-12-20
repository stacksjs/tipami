/**
 * The browser half of buying a Co-op Pass: send the buyer to the Stripe
 * Checkout the server opened, and pick the session up again when Stripe sends
 * them back with `?membership=cs_...`. The server confirms that session against
 * the account; the address only says which one to check.
 */

const sessionId = /^cs_(?:test|live)_[A-Za-z0-9_]{1,230}$/

/** Where Stripe should bring the buyer back to: this page, without a stale return marker. */
export function coopPassReturnPath(): string {
  const url = new URL(globalThis.location.href)
  url.searchParams.delete('membership')
  return url.pathname + url.search
}

/** Leave for the Stripe Checkout page. */
export function openCoopPassCheckout(checkoutUrl: string): void {
  globalThis.location.assign(checkoutUrl)
}

/** The Checkout Session Stripe returned the buyer from, removed from the address so a reload does not confirm it again. */
export function takeCoopPassReturn(): string {
  try {
    const url = new URL(globalThis.location.href)
    const id = url.searchParams.get('membership') ?? ''
    if (!url.searchParams.has('membership'))
      return ''
    url.searchParams.delete('membership')
    globalThis.history.replaceState(globalThis.history.state, '', url.href)
    return sessionId.test(id) ? id : ''
  }
  catch {
    return ''
  }
}
