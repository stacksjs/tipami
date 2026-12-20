import { db } from '@stacksjs/database/runtime'
import { sandboxKeys } from '../Payment/sandbox'
import { isExpectedStripeMode } from '../Payment/stripe-mode'
import { reportProviderFailure } from '../Payment/provider-error'

type Share = {
  id: number
  uuid: string
  group_order_id: number
  stripe_payment_intent_id: string
  amount_cents: number
  currency: string
  paid_at: string | null
}

type Metadata = { groupOrderId: string, groupShareUuid: string }
type Card = {
  id: string
  status: string
  livemode: boolean
  amount: number
  amount_received: number
  currency: string
  metadata: Record<string, string>
  transfer_data?: unknown
  application_fee_amount?: number | null
  latest_charge: string | null | {
    created: number
    livemode: boolean
    disputed: boolean
    amount_refunded: number
    amount_captured: number
  }
}

type Refund = {
  id: string
  payment_intent?: unknown
  status?: string | null
  amount: number
  currency: string
  metadata?: Record<string, string> | null
}

interface Cards {
  retrieve: (id: string) => Promise<Card>
  cancel: (id: string, metadata: Metadata) => Promise<Card>
  list: (id: string) => Promise<Refund[]>
  refund: (id: string, amount: number, metadata: Metadata) => Promise<Refund>
}

async function sandbox(): Promise<Cards | null> {
  if ('reason' in sandboxKeys())
    return null
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  const options = { timeout: 5000, maxNetworkRetries: 0 }
  return {
    retrieve: id => stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] }, options),
    cancel: (id, metadata) => stripe.paymentIntents.cancel(id, {}, {
      ...options, idempotencyKey: stacksIdempotencyKey('tipami.group.cancel', metadata.groupShareUuid, id),
    }),
    list: async id => (await stripe.refunds.list({ payment_intent: id, limit: 2 }, options)).data,
    refund: (id, amount, metadata) => stripe.refunds.create({ payment_intent: id, amount, metadata }, {
      ...options, idempotencyKey: stacksIdempotencyKey('tipami.group.abandoned', metadata.groupShareUuid, id),
    }),
  }
}

async function returnCard(share: Share, cards: Cards) {
  const id = share.stripe_payment_intent_id
  const amount = share.amount_cents
  if (!/^pi_[a-zA-Z0-9_]+$/.test(id) || !Number.isSafeInteger(amount) || amount <= 0)
    return null
  const metadata = { groupOrderId: String(share.group_order_id), groupShareUuid: share.uuid }
  const matches = (card: Card) => card.id === id && isExpectedStripeMode(card) && !card.transfer_data && !card.application_fee_amount
    && card.amount === amount && card.currency === share.currency
    && card.metadata?.groupOrderId === metadata.groupOrderId && card.metadata.groupShareUuid === share.uuid
  let card = await cards.retrieve(id)
  if (!matches(card))
    return null
  if (card.amount_received === 0 && !share.paid_at) {
    if (['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(card.status))
      card = await cards.cancel(id, metadata)
    if (matches(card) && card.status === 'canceled' && card.amount_received === 0)
      return { status: 'cancelled' as const, paid_at: null }
    return null
  }

  const charge = card.latest_charge
  if (card.status !== 'succeeded' || card.amount_received !== amount || !charge || typeof charge === 'string'
    || !isExpectedStripeMode(charge) || charge.disputed || charge.amount_captured !== amount)
    return null
  // A worker may have stopped after Stripe accepted the refund. Check history
  // even after the provider's idempotency window has elapsed.
  const prior = await cards.list(id)
  if (prior.length > 1 || (!prior.length && charge.amount_refunded !== 0))
    return null
  const refund = prior[0] ?? await cards.refund(id, amount, metadata)
  if (!refund.id || refund.status !== 'succeeded' || refund.payment_intent !== id
    || refund.currency !== share.currency || refund.amount !== amount
    || refund.metadata?.groupOrderId !== metadata.groupOrderId || refund.metadata.groupShareUuid !== share.uuid)
    return null
  return { status: 'refunded' as const, paid_at: share.paid_at ?? new Date(charge.created * 1000).toISOString() }
}

/** Housekeeping commits cancellation under the order write lock first.
 * Work from bound intents, including confirmations that never reached the app. */
export async function reconcileAbandonedGroupCards(provider?: Cards) {
  const summary = { cancelled: 0, refunded: 0, unresolved: 0 }
  const shares = await db.unsafe(`
    SELECT s.* FROM group_order_shares s
    JOIN group_orders g ON g.id = s.group_order_id
    WHERE g.status = 'cancelled' AND g.payment_mode = 'split'
      AND s.status IN ('paid', 'pending') AND s.stripe_payment_intent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM orders WHERE group_order_id = g.id)
      AND NOT EXISTS (SELECT 1 FROM payments WHERE transaction_id = s.stripe_payment_intent_id)
    ORDER BY julianday(s.updated_at), s.id LIMIT 10
  `).execute() as Share[]
  if (!shares.length)
    return summary
  const cards = provider ?? await sandbox()
  if (!cards)
    return { ...summary, unresolved: shares.length }

  const deadline = Date.now() + 30_000
  for (const share of shares) {
    if (Date.now() >= deadline)
      break
    const result = await returnCard(share, cards).catch((error) => {
      reportProviderFailure('Could not return an abandoned group share card payment', error, { groupShareId: share.id, intentId: share.stripe_payment_intent_id })
      return null
    })
    const updated = await db.updateTable('group_order_shares')
      .set({ ...result, updated_at: new Date().toISOString() } as never)
      .where('id', '=', share.id).where('uuid', '=', share.uuid)
      .where('stripe_payment_intent_id', '=', share.stripe_payment_intent_id)
      .where('status', 'in', ['pending', 'paid']).returning(['id']).executeTakeFirst()
    if (updated)
      summary[result?.status ?? 'unresolved']++
  }
  return summary
}

export const unplacedGroupPaymentRows = `
  FROM group_orders g
  JOIN businesses b ON b.id = g.business_id
  JOIN group_checkouts c ON c.group_order_id = g.id
  JOIN group_order_shares s ON s.group_order_id = g.id
  WHERE g.payment_mode = 'split' AND g.status IN ('locked', 'cancelled')
    AND NOT EXISTS (SELECT 1 FROM orders WHERE group_order_id = g.id)
  GROUP BY g.id, s.currency
  HAVING SUM(CASE WHEN s.status = 'paid' THEN s.amount_cents ELSE 0 END) > 0
    OR COUNT(*) FILTER (WHERE s.status = 'pending' AND s.stripe_payment_intent_id IS NOT NULL) > 0
`

// A paid group can have no order number yet. Never return the invitation,
// checkout JSON, diner identities or provider references to the dashboard.
export async function unplacedGroupPayments() {
  return await db.unsafe(`
    SELECT g.id AS groupId, b.name AS businessName, s.currency,
      json_extract(c.checkout, '$.placeBy') AS placeBy,
      json_extract(c.checkout, '$.timeZone') AS timeZone,
      COUNT(*) AS totalShares,
      COUNT(*) FILTER (WHERE s.status = 'paid') AS paidShares,
      SUM(CASE WHEN s.status = 'paid' THEN s.amount_cents ELSE 0 END) AS paidCents,
      SUM(CASE WHEN s.status = 'pending' THEN s.amount_cents ELSE 0 END) AS unconfirmedCents,
      SUM(CASE WHEN s.status = 'pending' AND s.stripe_payment_intent_id IS NOT NULL THEN s.amount_cents ELSE 0 END) AS pendingCardCents,
      COUNT(*) FILTER (WHERE s.status = 'pending' AND s.stripe_payment_intent_id IS NOT NULL) AS pendingCards,
      CASE WHEN g.status = 'cancelled' THEN 'cancelled'
           WHEN julianday(json_extract(c.checkout, '$.placeBy')) < julianday('now') THEN 'expired'
           WHEN COUNT(*) FILTER (WHERE s.status != 'paid') = 0 THEN 'ready'
           ELSE 'waiting' END AS state
    ${unplacedGroupPaymentRows}
    ORDER BY g.status = 'cancelled' DESC, placeBy, g.id
  `).execute() as Array<{
    groupId: number
    businessName: string
    currency: string
    placeBy: string
    timeZone: string | null
    totalShares: number
    paidShares: number
    paidCents: number
    unconfirmedCents: number
    pendingCardCents: number
    pendingCards: number
    state: 'cancelled' | 'expired' | 'ready' | 'waiting'
  }>
}
