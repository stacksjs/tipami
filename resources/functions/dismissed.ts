/**
 * Offers somebody closed, so a closed offer stays closed on the next visit.
 *
 * Kept per browser under the app's `tipami.` prefix, which means signing out
 * forgets it with everything else of that person's (see
 * `forgetBrowserBuyer`). Where storage is blocked an offer is closed for the
 * visit, which is all a page can do there.
 */
const key = (offer: string) => `tipami.dismissed.${offer}`

/** The Co-op Pass offer, one offer wherever it is drawn: closing it once closes it everywhere. */
export const PASS_OFFER = 'pass-offer'

export function wasDismissed(offer: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key(offer)) === '1'
  }
  catch {
    return false
  }
}

export function dismiss(offer: string): void {
  try {
    globalThis.localStorage?.setItem(key(offer), '1')
  }
  catch {
    // Storage is blocked: closed for this visit.
  }
}
