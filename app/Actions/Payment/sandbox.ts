import { config } from '@stacksjs/config'
import { t } from '../Locale/translate'
import type { StripeMode } from './stripe-mode'
import { stripeMode } from './stripe-mode'

export const MIN_STRIPE_CHARGE_CENTS = 50

type SandboxKeys = { secret: string, publishable: string }
  | { reason: string, detailKey: 'no_provider' | 'live_key' | 'invalid_keys' }

/**
 * A pair of Stripe keys from the configured mode, and only that mode.
 *
 * Pure and exported so it can be tested directly. This is the one rule in the
 * app that must never quietly stop working. In test mode, which the public
 * demo always runs, the only thing standing between demonstrating a checkout
 * and charging a stranger for food from a restaurant that does not exist is
 * this string comparison, so a live key is refused outright. In live mode,
 * which an operator has to choose explicitly with `TIPAMI_STRIPE_MODE=live`, a
 * test key is refused instead: a deployment that believes it takes real money
 * must not quietly take pretend money.
 */
export function assessKeys(secret: string, publishable: string, mode: StripeMode = stripeMode()): SandboxKeys {
  if (mode === 'live') {
    if (!secret && !publishable)
      return { detailKey: 'no_provider', reason: t('payment_errors.no_provider') }
    if (!/^sk_live_[A-Za-z0-9_]+$/.test(secret) || !/^pk_live_[A-Za-z0-9_]+$/.test(publishable))
      return { detailKey: 'invalid_keys', reason: t('payment_errors.live_keys_incomplete') }
    return { secret, publishable }
  }

  const liveKey = /^\s*(?:sk|rk|pk)_live_/
  if (liveKey.test(secret) || liveKey.test(publishable))
    return { detailKey: 'live_key', reason: t('payment_errors.live_key_refused') }

  if (!secret && !publishable)
    return { detailKey: 'no_provider', reason: t('payment_errors.no_provider') }

  if (!/^sk_test_[A-Za-z0-9_]+$/.test(secret) || !/^pk_test_[A-Za-z0-9_]+$/.test(publishable))
    return { detailKey: 'invalid_keys', reason: t('payment_errors.test_keys_incomplete') }

  return { secret, publishable }
}

/** The configured Stripe keys, when they are a usable pair for the configured mode. */
export function sandboxKeys(): SandboxKeys {
  const payment = config.payment as Record<string, any> | undefined

  return assessKeys(
    String(payment?.stripe?.secretKey ?? ''),
    String(payment?.stripe?.publishableKey ?? ''),
  )
}
