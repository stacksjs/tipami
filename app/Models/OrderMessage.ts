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
  indexes: [
    { name: 'order_messages_order_id_index', columns: ['order_id'] },
    // A line sent again under the same key is the same line, however many times it arrives.
    { name: 'order_messages_order_sender_send_key_unique', columns: ['order_id', 'sender', 'send_key'], unique: true },
  ],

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

    /** The key its sender's device gave this line, so a resend is not a second one. Null from an older app. */
    sendKey: {
      order: 4,
      fillable: true,
      hidden: true,
      validation: { rule: schema.string().max(64) },
      factory: () => null,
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
