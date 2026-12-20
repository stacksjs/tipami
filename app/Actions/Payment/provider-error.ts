import { log } from '@stacksjs/logging'

/**
 * What went wrong when Tipami asked Stripe to move or check money.
 *
 * Every money path retries on a schedule and lands in Payment Review when the
 * retries run out. That is right for a network blip, a rate limit or a Stripe
 * outage, which fix themselves. It is wrong for a revoked key, a missing
 * permission or a request Stripe rejects as invalid: those fail identically
 * every time, so retrying only delays the moment an operator finds out, and
 * when the error is swallowed they find out with no idea why.
 *
 * So each failure is classified once, here, and logged with its context:
 * permanent failures go to review at once, transient ones keep retrying.
 */
export interface ProviderFailure {
  permanent: boolean
  /** Stripe's error code (`resource_missing`, `api_key_expired`, ...) when it sent one. */
  code: string | null
  statusCode: number | null
  /** Operator-readable: the code and the provider's message, bounded for storage. */
  reason: string
}

/**
 * A stored payment record that cannot be reconciled as it stands.
 *
 * Thrown by Tipami's own checks rather than by Stripe. Retrying reads the same
 * rows and fails the same way, so it is always permanent.
 */
export class PaymentInconsistencyError extends Error {
  override name = 'PaymentInconsistencyError'
}

const permanentTypes = new Set([
  'StripeAuthenticationError',
  'StripePermissionError',
  'StripeInvalidRequestError',
  'StripeIdempotencyError',
  'StripeCardError',
  'StripeInvalidGrantError',
  'StripeSignatureVerificationError',
])
const transientTypes = new Set(['StripeRateLimitError', 'StripeConnectionError', 'StripeAPIError'])
// A short platform balance fills up again: the same request succeeds once funds arrive.
const transientCodes = new Set(['lock_timeout', 'rate_limit', 'balance_insufficient'])

function field(error: unknown, key: string): unknown {
  return error && typeof error === 'object' && key in error ? (error as Record<string, unknown>)[key] : undefined
}

export function classifyProviderError(error: unknown): ProviderFailure {
  const type = String(field(error, 'type') ?? field(error, 'name') ?? '')
  const rawCode = field(error, 'code')
  const code = typeof rawCode === 'string' && rawCode ? rawCode : null
  const rawStatus = field(error, 'statusCode')
  const statusCode = typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? rawStatus : null
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : String(field(error, 'message') ?? 'Unknown error')

  let permanent: boolean
  if (error instanceof PaymentInconsistencyError)
    permanent = true
  else if ((code && transientCodes.has(code)) || statusCode === 429 || (statusCode !== null && statusCode >= 500) || transientTypes.has(type))
    permanent = false
  else if (permanentTypes.has(type) || (statusCode !== null && statusCode >= 400 && statusCode < 500))
    permanent = true
  else
    // Timeouts, DNS failures and anything unrecognised: assume it may pass.
    permanent = false

  const reason = `${code ? `${code}: ` : ''}${message}`.replace(/\s+/g, ' ').trim().slice(0, 500)
  return { permanent, code, statusCode, reason }
}

/**
 * Log a failed provider call with what it was for, and say whether to retry.
 *
 * Permanent failures are errors, because an operator has to act; transient
 * ones are warnings, because the next attempt will most likely succeed.
 */
export function reportProviderFailure(message: string, error: unknown, context: Record<string, unknown>): ProviderFailure {
  const failure = classifyProviderError(error)
  const details = { ...context, permanent: failure.permanent, code: failure.code, statusCode: failure.statusCode, reason: failure.reason }
  if (failure.permanent)
    void log.error(message, error, details)
  else
    void log.warn(message, details)
  return failure
}

/**
 * Why a payment, refund or transfer is waiting in an operator's review queue.
 *
 * Stored beside the review state (`review_reason`, `review_detail`) so the
 * queue can say what happened instead of only that something did:
 *
 * - `provider_refused`: Stripe refused the request, and would refuse it again.
 * - `retries_exhausted`: every scheduled attempt failed or was still pending.
 * - `records_mismatch`: Tipami's records and the provider's do not agree.
 * - `provider_unavailable`: no payment provider was configured to ask.
 */
export const PAYMENT_REVIEW_REASONS = ['provider_refused', 'retries_exhausted', 'records_mismatch', 'provider_unavailable'] as const
export type PaymentReviewReason = typeof PAYMENT_REVIEW_REASONS[number]

export interface PaymentReviewNote {
  reason: PaymentReviewReason
  /** The provider's own words (code and message), bounded; null when Tipami's own check decided. */
  detail: string | null
}

/**
 * The review note for a failure: `provider_refused` when the provider refused
 * outright, otherwise `fallback`, with the provider's message kept either way.
 */
export function paymentReviewNote(failure: ProviderFailure | null | undefined, fallback: PaymentReviewReason): PaymentReviewNote {
  return {
    reason: failure?.permanent ? 'provider_refused' : fallback,
    detail: failure?.reason ? failure.reason.slice(0, 500) : null,
  }
}
