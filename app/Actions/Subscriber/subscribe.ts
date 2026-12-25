import { log } from '@stacksjs/logging'
import { lists, signConfirmationToken, subscribe as joinList } from '@stacksjs/newsletter'
import { rateLimit } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { sendSubscriptionConfirmRequest } from '@stacksjs/defaults/app/Mail/SubscriptionConfirmRequest'
import { t } from '../Locale/translate'

/**
 * Take an email address for the "tell me when somewhere near me delivers" form.
 *
 * The address joins one list of its own, `delivery-near-you`, through
 * `@stacksjs/newsletter`, and only once its owner says so: the list has double
 * opt-in on, so a signup is held as pending and the address is sent a link
 * (`GET /api/email/confirm`, the framework's) that confirms it. Until then no
 * campaign reaches it. Without that step anyone could put anyone's address on
 * the list, and the first thing its owner heard from us would be mail they
 * never asked for. A list of its own keeps the page's promise of one address,
 * one purpose: general newsletters go to other lists.
 *
 * Deliberately hard to use as an oracle. The same answer comes back whether
 * the address was new, already waiting, already confirmed or suppressed,
 * because the alternative is an endpoint that tells anybody who asks whether a
 * given person signed up here, and it is unauthenticated.
 *
 * That is also why a duplicate is not an error. Somebody who submits twice
 * because they forgot is not doing anything wrong. Asking again while still
 * pending sends the link again, at most a few times a day per address, so the
 * form cannot be used to flood somebody's inbox from many networks at once.
 */

export interface SubscribeResult {
  ok: boolean
  /** Present only when the address itself could not be accepted. */
  error?: string
}

export const DELIVERY_LIST_SLUG = 'delivery-near-you'

const SOURCES = new Set(['home', 'place', 'footer'])

/** Confirmation emails one address may be sent in a day, whoever asks. */
const CONFIRMATIONS_PER_ADDRESS_PER_DAY = 3

async function deliveryList(): Promise<void> {
  if (await lists.find(DELIVERY_LIST_SLUG))
    return
  try {
    await lists.create({
      name: 'Delivery near you',
      slug: DELIVERY_LIST_SLUG,
      description: 'One email when a place near you starts taking orders.',
      doubleOptIn: true,
      isPublic: false,
    })
  }
  catch (error) {
    // Two first signups can race to create it; the loser finds the winner's.
    if (!await lists.find(DELIVERY_LIST_SLUG))
      throw error
  }
}

/** Whether this address may be sent another confirmation link today. */
async function mayMailAddress(email: string): Promise<boolean> {
  try {
    await rateLimit('subscribe-confirm-mail', CONFIRMATIONS_PER_ADDRESS_PER_DAY, { identity: `email:${email}` }).over(24 * 60 * 60)
    return true
  }
  catch (error) {
    if ((error as { status?: number })?.status === 429)
      return false
    throw error
  }
}

export async function subscribe(rawEmail: unknown, rawSource: unknown): Promise<SubscribeResult> {
  const checked = await validateActionPayload(
    { email: typeof rawEmail === 'string' ? rawEmail : '' },
    { email: 'email' },
  )

  if (!checked.valid)
    return { ok: false, error: t('refusals.email_invalid') }

  const email = String(checked.validated.email)

  // An unrecognised source is recorded as unknown rather than rejected: it is
  // our own field for our own diagnostics, and it should never be the reason
  // somebody's signup fails.
  const source = SOURCES.has(String(rawSource ?? '')) ? String(rawSource) : 'unknown'

  try {
    await deliveryList()
    const result = await joinList(email, { list: DELIVERY_LIST_SLUG, source, confirmation: 'list' })

    if (result.pending && await mayMailAddress(email)) {
      const token = signConfirmationToken({ subscriptionId: result.subscriberId, email, listId: result.listId })
      // Sent after answering, so a slow mail provider never holds up the form;
      // a failure is logged, and asking again sends a fresh link.
      sendSubscriptionConfirmRequest({ to: email, token }).catch((error: unknown) => {
        log.error('[subscribe] confirmation email failed', { error: error instanceof Error ? error.message : String(error) })
      })
    }
  }
  catch (error) {
    // The table missing, the database refusing the write: a failure, and
    // swallowing it would report success while dropping the address on the
    // floor, which is the one outcome this form must not have.
    log.error('[subscribe] signup failed', { error: error instanceof Error ? error.message : String(error) })
    return { ok: false, error: t('refusals.save_failed') }
  }

  return { ok: true }
}
