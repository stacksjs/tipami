import type { DeliveryIssue } from '../../app/Actions/Delivery/issues'

/**
 * Small pieces the marketplace console and its tab components share: where
 * an order's support or payment queue lives, and what the retry button on a
 * failed delivery says.
 */

/** The console's labels a delivery issue row reads. */
export interface DeliveryWords {
  numberLocale: string
  orderReference: string
  assignmentReleased: string
  pickupFailed: string
  dropoffFailed: string
  reopenDispatch: string
  retryPickup: string
  dispatchReplacement: string
}

/** The console opened on one queue, narrowed to an order when one is given. */
export function orderQueueUrl(section: 'orderSupport' | 'paymentReview', orderId: number | undefined, locale: string): string {
  const query = new URLSearchParams({ section, locale })
  if (orderId !== undefined)
    query.set('orderId', String(orderId))
  return `/marketplace?${query}`
}

/** Reopen when the retries ran out, otherwise retry the pickup or send a replacement. */
export function retryLabel(issue: Pick<DeliveryIssue, 'canReopen' | 'type'>, words: Pick<DeliveryWords, 'reopenDispatch' | 'retryPickup' | 'dispatchReplacement'>): string {
  if (issue.canReopen)
    return words.reopenDispatch

  return issue.type === 'pickup' ? words.retryPickup : words.dispatchReplacement
}
