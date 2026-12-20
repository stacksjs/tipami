import { clientAddress, rateLimit, rateLimitStatus } from '@stacksjs/router'

/**
 * Pacing for promo code guesses.
 *
 * Quoting is generous (a checkout re-quotes on every change), so a hidden code
 * could otherwise be found by trying words through `/orders/quote`. Only a code
 * that matches nothing counts here, so a buyer re-quoting with a real code is
 * never slowed down. Two buckets, so neither a fresh browser token nor a new
 * address alone resets the count: one per browser and a wider one per network
 * address, which a household or office shares.
 */

const WINDOW_SECONDS = 60 * 60
const PER_BROWSER = 10
const PER_ADDRESS = 30

function buckets(request: any, visitorToken: string): Array<{ key: string, max: number, identity: string }> {
  const address = (request ? clientAddress(request) : null) ?? 'unknown'
  return [
    { key: 'promo-miss-browser', max: PER_BROWSER, identity: `visitor:${visitorToken || 'none'}` },
    { key: 'promo-miss-address', max: PER_ADDRESS, identity: `ip:${address}` },
  ]
}

/** Whether this requester has guessed wrong too often to try another code now. */
export async function promoGuessesExhausted(request: any, visitorToken: string): Promise<boolean> {
  for (const bucket of buckets(request, visitorToken)) {
    const status = await rateLimitStatus(bucket.key, bucket.max, WINDOW_SECONDS, { identity: bucket.identity })
    if (status && status.remaining <= 0)
      return true
  }
  return false
}

/** Count a code that matched nothing. Reaching the limit is answered on the next try, by `promoGuessesExhausted`. */
export async function countPromoMiss(request: any, visitorToken: string): Promise<void> {
  for (const bucket of buckets(request, visitorToken)) {
    try {
      await rateLimit(bucket.key, bucket.max, { identity: bucket.identity }).over(WINDOW_SECONDS)
    }
    catch (error) {
      if ((error as { status?: number })?.status !== 429)
        throw error
    }
  }
}
