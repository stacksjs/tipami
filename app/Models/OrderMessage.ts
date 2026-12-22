import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A line between a buyer and the courier carrying their order.
 *
 * "The gate is open", "I am at the side door". It belongs to the order, lasts
 * as long as the delivery does, and is read by the two people it concerns and
 * nobody else.
 */
export default defineModel({
  name: 'OrderMessage',
  table: 'order_messages',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'Order', onDelete: 'cascade' }],

  // An order's thread is read by order, and deleting an order cascades here.
  indexes: [{ name: 'order_messages_order_id_index', columns: ['order_id'] }],

  traits: {
    gdpr: { subject: { via: 'Order' }, erasure: 'delete', basis: 'contract', purpose: 'Messages between the customer, the kitchen and the courier' },
    useUuid: true,
    useTimestamps: true,
    useSeeder: { count: 0 },
  },

  attributes: {
    /** Who wrote it. */
    sender: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.enum(['buyer', 'courier']).required() },
    },

    body: {
      personal: true,
      order: 2,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(500) },
    },

    /** When the other side saw it. Null until then. */
    readAt: {
      order: 3,
      fillable: true,
      validation: { rule: schema.timestamp() },
      factory: () => null,
    },
  },

  dashboard: { enabled: false },
} as const)
