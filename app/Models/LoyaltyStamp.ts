import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** A delivered order earns one stamp, even when its delivery event is replayed. */
export default defineModel({
  name: 'LoyaltyStamp',
  table: 'loyalty_stamps',
  indexes: [{ name: 'loyalty_stamps_card', columns: ['loyalty_card_id'] }],
  attributes: {
    uuid: { required: true, unique: true, validation: { rule: schema.string() } },
    orderId: { required: true, unique: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'orders' } },
    loyaltyCardId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'loyalty_cards' } },
    businessId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'businesses' } },
    customerId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'customers' } },
    revokedAt: { nullable: true, validation: { rule: schema.timestamp() } },
    // Restore only a stamp actually taken from the balance, never one already spent.
    reclaimed: { required: true, default: 0, validation: { rule: schema.number().min(0).max(1) } },
    createdAt: { required: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
    updatedAt: { required: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
  },
  dashboard: { enabled: false },
} as const)
