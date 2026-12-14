import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** The quote diners agreed to. The invitation never grants access to this row. */
export default defineModel({
  name: 'GroupCheckout',
  table: 'group_checkouts',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },
  attributes: {
    groupOrderId: {
      required: true,
      unique: true,
      validation: { rule: schema.number().min(1) },
      foreignKey: { table: 'group_orders', onDelete: 'restrict' },
    },
    checkout: { type: 'text', required: true, hidden: true },
    items: { type: 'text', required: true, hidden: true },
  },
  dashboard: { enabled: false },
} as const)
