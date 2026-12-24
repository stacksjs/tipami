import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** One payable portion of the frozen total for a served table. */
export default defineModel({
  name: 'DineTabShare',
  table: 'dine_tab_shares',
  traits: { useUuid: true, useTimestamps: true },
  belongsTo: [
    { model: 'Tab', onDelete: 'restrict' },
    { model: 'Customer', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'dine_tab_shares_tab_number_unique', columns: ['tab_id', 'share_number'], unique: true },
    { name: 'dine_tab_shares_checkout_unique', columns: ['stripe_checkout_id'], unique: true },
    { name: 'dine_tab_shares_payment_unique', columns: ['stripe_payment_id'], unique: true },
  ],
  attributes: {
    tabId: { required: true, validation: { rule: schema.number().min(1) } },
    customerId: { nullable: true, validation: { rule: schema.number().min(1) } },
    shareNumber: { required: true, validation: { rule: schema.number().min(1).max(40) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(3) } },
    itemIds: { nullable: true, validation: { rule: schema.string() } },
    checkoutLocale: { nullable: true, validation: { rule: schema.enum(['en', 'de', 'nl']) } },
    checkoutAttempt: { nullable: true, validation: { rule: schema.string().max(36) } },
    checkoutExpiresAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    stripeCheckoutId: { nullable: true, validation: { rule: schema.string().max(255) } },
    stripePaymentId: { nullable: true, validation: { rule: schema.string().max(255) } },
    paidAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    /** How staff closed a share nobody paid through Tipami: the restaurant took the money itself, or let it go. */
    closedOutside: { nullable: true, validation: { rule: schema.enum(['paid_directly', 'written_off']) } },
    closedOutsideAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    /** The member of staff who closed it. */
    userId: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
