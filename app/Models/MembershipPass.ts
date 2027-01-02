import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'MembershipPass',
  table: 'membership_passes',
  belongsTo: [
    { model: 'Customer', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'membership_passes_user_status_idx', columns: ['user_id', 'status'] },
    { name: 'membership_passes_subscription_unique', columns: ['stripe_subscription_id'], unique: true, where: 'stripe_subscription_id IS NOT NULL AND stripe_subscription_id != \'\'' },
    { name: 'membership_passes_checkout_unique', columns: ['stripe_checkout_id'], unique: true, where: 'stripe_checkout_id IS NOT NULL' },
    { name: 'membership_passes_status_period_end_instant_index', columns: ['status', 'current_period_end'], expressions: { current_period_end: 'julianday' } },
  ],
  attributes: {
    uuid: { required: true, unique: true, validation: { rule: schema.string() } },
    userId: { required: true, validation: { rule: schema.number().min(1) } },
    customerId: { nullable: true, validation: { rule: schema.number().min(1) } },
    planCode: { required: true, default: 'local_coop_monthly', validation: { rule: schema.string() } },
    status: { required: true, default: 'active', validation: { rule: schema.string() } },
    currency: { required: true, default: 'usd', validation: { rule: schema.string() } },
    monthlyCents: { required: true, default: 799, validation: { rule: schema.number().min(0) } },
    waiveServiceFee: { required: true, default: 1, validation: { rule: schema.number().min(0) } },
    waivePriorityFee: { required: true, default: 1, validation: { rule: schema.number().min(0) } },
    currentPeriodEnd: { nullable: true, validation: { rule: schema.timestamp() } },
    stripeSubscriptionId: { nullable: true, validation: { rule: schema.string() } },
    stripeCheckoutId: { nullable: true, validation: { rule: schema.string() } },
    stripeCustomerId: { nullable: true, validation: { rule: schema.string() } },
    cancelAtPeriodEnd: { required: true, default: 0, validation: { rule: schema.number().min(0) } },
    createdAt: { nullable: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
    updatedAt: { nullable: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
  },
  dashboard: { enabled: false },
} as const)
