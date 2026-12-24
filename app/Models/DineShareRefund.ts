import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** The one full refund allowed for a verified dine-in payment. */
export default defineModel({
  name: 'DineShareRefund',
  table: 'dine_share_refunds',
  traits: { useUuid: true, useTimestamps: true },
  belongsTo: [
    { model: 'DineTabShare', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'dine_share_refunds_share_unique', columns: ['dine_tab_share_id'], unique: true },
    { name: 'dine_share_refunds_provider_unique', columns: ['stripe_refund_id'], unique: true },
  ],
  attributes: {
    dineTabShareId: { required: true, validation: { rule: schema.number().min(1) } },
    userId: { nullable: true, validation: { rule: schema.number().min(1) } },
    state: { required: true, validation: { rule: schema.enum(['pending', 'review', 'refunded']) } },
    /** `credited` closes one that never went through: its diner was given Tipami credit instead. */
    reviewReason: { nullable: true, validation: { rule: schema.enum(['ledger', 'payment', 'provider', 'confirmation', 'failed', 'credited']) } },
    /** The provider's own message when it refused the refund, bounded. */
    reviewDetail: { nullable: true, validation: { rule: schema.string().max(500) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(3) } },
    allocation: { nullable: true, validation: { rule: schema.string() } },
    /** Attempts that never paid the guest back. Each has its own idempotency key. */
    attempt: { required: true, default: 0, validation: { rule: schema.number().min(0) } },
    /** Who paid the guest back another way, once Stripe could not. */
    settledOutsideBy: { nullable: true, validation: { rule: schema.enum(['restaurant', 'platform']) } },
    requestedAt: { required: true, validation: { rule: schema.number().min(1) } },
    checkNumber: { required: true, default: 0, validation: { rule: schema.number().min(0) } },
    stripeRefundId: { nullable: true, validation: { rule: schema.string().max(255) } },
    refundedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
