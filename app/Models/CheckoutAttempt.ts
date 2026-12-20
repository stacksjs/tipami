import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * One submitted checkout, keyed by the buyer's placement key.
 *
 * Written when `POST /api/orders` starts with a placement key, settled to
 * `placed` in the same transaction as the order, or to `failed` when
 * placement refuses it. Clients read it back through
 * `GET /api/checkout/attempts/{key}` after any interruption. The state
 * machine is described in app/Actions/Order/checkout-attempt.ts.
 */
export default defineModel({
  name: 'CheckoutAttempt',
  table: 'checkout_attempts',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },
  attributes: {
    // SHA-256 of the placement key: the key itself is the buyer's to keep.
    keyHash: {
      required: true,
      unique: true,
      hidden: true,
      validation: { rule: schema.string().max(64) },
    },
    customerId: {
      required: true,
      validation: { rule: schema.number().min(1) },
      foreignKey: { table: 'customers', onDelete: 'cascade' },
    },
    requestFingerprint: {
      required: true,
      hidden: true,
      validation: { rule: schema.string().max(64) },
    },
    status: {
      required: true,
      default: 'created',
      validation: { rule: schema.enum(['created', 'placed', 'failed']) },
    },
    orderId: {
      nullable: true,
      validation: { rule: schema.number().min(1) },
      foreignKey: { table: 'orders', onDelete: 'cascade' },
    },
    failureCode: {
      nullable: true,
      validation: { rule: schema.string().max(64) },
    },
    failureReason: {
      nullable: true,
      type: 'text',
    },
  },
  dashboard: { enabled: false },
} as const)
