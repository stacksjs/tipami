import type { Stripe } from '@stacksjs/payments'
import { env } from '@stacksjs/env'
import { log } from '@stacksjs/logging'

/**
 * Which Stripe mode this deployment takes payments in.
 *
 * One setting, `TIPAMI_STRIPE_MODE`, decides it, and everything that checks a
 * Stripe object's `livemode` asks here rather than assuming. The keys must
 * agree (`sandboxKeys` refuses a pair from the other mode), every object read
 * back from Stripe must agree, and every webhook event must agree. Anything
 * else is refused, so a test object can never settle a live order and a live
 * object can never settle a test one.
 *
 * Test is the default and what the public demo runs: the merchants are
 * invented, so a live deployment is a deliberate operator decision, never an
 * accident of a missing variable. Any value other than `live` means test.
 */
export type StripeMode = 'test' | 'live'

export function stripeMode(): StripeMode {
  return String(env.TIPAMI_STRIPE_MODE ?? '').trim().toLowerCase() === 'live' ? 'live' : 'test'
}

/** Whether a Stripe object was created in this deployment's mode. A missing flag never matches. */
export function isExpectedStripeMode(object: { livemode?: boolean | null } | null | undefined): boolean {
  return typeof object?.livemode === 'boolean' && object.livemode === (stripeMode() === 'live')
}

/** The note stored on a payment row, so nobody reads a test payment as real money. */
export function stripePaymentNote(): string {
  return stripeMode() === 'live' ? 'Stripe live payment.' : 'Stripe test mode. No money moved.'
}

/** Checkout Session ids carry their mode in the prefix: `cs_test_` or `cs_live_`. */
export function stripeCheckoutSessionPrefix(): `cs_${StripeMode}_` {
  return `cs_${stripeMode()}_`
}

/** Whether a string is a Checkout Session id of this deployment's mode. */
export function isStripeCheckoutSessionId(value: string): boolean {
  return new RegExp(`^${stripeCheckoutSessionPrefix()}[a-z0-9_]{1,230}$`, 'i').test(value)
}

/**
 * Whether a verified webhook event should be acknowledged without acting on it.
 *
 * Two kinds of event are acknowledged and deliberately dropped, each with a log
 * line saying why, because Stripe stops retrying an acknowledged event and a
 * silent 200 would hide a misconfigured endpoint forever:
 *
 * - An event from the other mode. A test-mode deployment must never settle on a
 *   live event and the reverse. Seeing one means the endpoint's signing secret
 *   is shared across modes, or the endpoint is registered in the wrong one.
 * - An event about a connected account (`event.account` is set). Every Tipami
 *   endpoint is registered as a platform endpoint: orders use destination
 *   charges and separate transfers, CSA shares and table bills charge on the
 *   platform, so every PaymentIntent, Checkout Session, refund and transfer
 *   these handlers settle lives on the platform account and arrives without
 *   `account`. Stripe only delivers connected-account events to an endpoint
 *   registered for Connect, which Tipami never asks for, and nothing here can
 *   settle an object that lives on a merchant's own account.
 */
export function ignoredStripeEvent(event: Pick<Stripe.Event, 'id' | 'type' | 'livemode' | 'account'>, endpoint: string): boolean {
  if (event.account) {
    log.warn('Acknowledged a connected-account Stripe event without acting on it: this endpoint settles platform objects only. Register it as a platform endpoint, not for Connect.', {
      endpoint, eventId: event.id, eventType: event.type, account: event.account,
    })
    return true
  }
  if (!isExpectedStripeMode(event)) {
    log.warn(`Acknowledged a ${event.livemode ? 'live' : 'test'}-mode Stripe event without acting on it: this deployment runs in ${stripeMode()} mode (TIPAMI_STRIPE_MODE). Check which mode the webhook endpoint is registered in.`, {
      endpoint, eventId: event.id, eventType: event.type,
    })
    return true
  }
  return false
}
