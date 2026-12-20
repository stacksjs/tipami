import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'OrderCancellation',
  // Keep the table name used by existing cancellation records and queued jobs.
  table: 'delivery_cancellations',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useUuid: true, useTimestamps: true },

  belongsTo: [
    { model: 'Order', onDelete: 'restrict' },
    { model: 'DeliveryStop', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],

  indexes: [
    { name: 'delivery_cancellations_order_unique', columns: ['order_id'], unique: true },
    { name: 'delivery_cancellations_stop_unique', columns: ['delivery_stop_id'], unique: true },
  ],

  attributes: {
    source: {
      required: true,
      default: 'delivery',
      validation: { rule: schema.enum(['delivery', 'kitchen', 'checkout']) },
    },
    paymentState: {
      required: true,
      validation: { rule: schema.enum(['none', 'pending', 'refunded', 'review']) },
    },
    /** Why the refund went to review (see `PaymentReviewReason`), while it is there. */
    reviewReason: { nullable: true, validation: { rule: schema.enum(['provider_refused', 'retries_exhausted', 'records_mismatch', 'provider_unavailable']) } },
    /** The provider's own message for that review, bounded. */
    reviewDetail: { nullable: true, validation: { rule: schema.string().max(500) } },
  },

  dashboard: { enabled: false },
} as const)
