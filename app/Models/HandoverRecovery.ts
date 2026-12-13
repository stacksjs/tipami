import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'HandoverRecovery',
  table: 'handover_recoveries',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  indexes: [
    { name: 'handover_recoveries_order_round_unique', columns: ['order_id', 'round'], unique: true },
  ],

  attributes: {
    orderId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'orders', onDelete: 'restrict' } },
    userId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'users', onDelete: 'restrict' } },
    round: {
      required: true,
      validation: { rule: schema.number().min(1) },
    },

    confirmation: {
      required: true,
      validation: { rule: schema.enum(['buyer_and_restaurant_verified']) },
    },
  },

  dashboard: { enabled: false },
} as const)
