import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Money Stripe took back that Tipami did not ask for: a buyer's bank disputed
 * a charge, or somebody refunded one in the Stripe dashboard.
 */
export default defineModel({
  name: 'PaymentReversal',
  table: 'payment_reversals',
  traits: { useUuid: true, useTimestamps: true },
  // Null when the payment belongs to neither, such as a subscription's.
  belongsTo: [
    { model: 'Order', onDelete: 'restrict' },
    { model: 'DineTabShare', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'payment_reversals_reference_unique', columns: ['stripe_reference'], unique: true },
    { name: 'payment_reversals_order_index', columns: ['order_id'] },
  ],
  attributes: {
    orderId: { nullable: true, validation: { rule: schema.number().min(1) } },
    dineTabShareId: { nullable: true, validation: { rule: schema.number().min(1) } },
    /** The operator who marked it handled. */
    userId: { nullable: true, validation: { rule: schema.number().min(1) } },
    kind: { required: true, validation: { rule: schema.enum(['dispute', 'refund']) } },
    stripeReference: { required: true, validation: { rule: schema.string().max(255) } },
    stripePaymentId: { nullable: true, validation: { rule: schema.string().max(255) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(3) } },
    /** Stripe's own status and reason, as it last reported them. */
    status: { required: true, validation: { rule: schema.string().max(40) } },
    reason: { nullable: true, validation: { rule: schema.string().max(100) } },
    /** What is missing from Tipami's balance because of it, and so what the ledger holds. */
    withdrawnCents: { required: true, default: 0, validation: { rule: schema.number().min(0) } },
    /** When Stripe stops accepting evidence for a dispute, in Unix seconds. */
    evidenceDueAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    /** Unix seconds. Cleared when Stripe reports a new status, so it is looked at again. */
    handledAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
