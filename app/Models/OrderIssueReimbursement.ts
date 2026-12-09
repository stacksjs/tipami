import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** Separate verified reimbursement recorded after a confirmed support card refund fails. */
export default defineModel({
  name: 'OrderIssueReimbursement',
  table: 'order_issue_reimbursements',
  traits: {
    useUuid: true,
    useTimestamps: true,
  },
  indexes: [
    { name: 'order_issue_reimbursements_uuid_unique', columns: ['uuid'], unique: true },
    { name: 'order_issue_reimbursements_issue_unique', columns: ['order_issue_id'], unique: true },
    { name: 'order_issue_reimbursements_order_index', columns: ['order_id'] },
  ],
  attributes: {
    orderIssueId: { required: true, validation: { rule: schema.number().min(1) } },
    orderId: { required: true, validation: { rule: schema.number().min(1) } },
    customerId: { required: true, validation: { rule: schema.number().min(1) } },
    originalStripeRefundId: { required: true, validation: { rule: schema.string().max(255) } },
    method: { required: true, validation: { rule: schema.enum(['wallet_credit', 'external_transfer']) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(12) } },
    reference: { required: true, default: '', validation: { rule: schema.string().max(255) } },
    storeCreditId: { nullable: true, validation: { rule: schema.number().min(1) } },
    operatorUserId: { required: true, validation: { rule: schema.number().min(1) } },
    note: { required: true, default: '', validation: { rule: schema.string().max(500) } },
    reimbursedAt: { required: true, validation: { rule: schema.string().max(64) } },
  },
  dashboard: { enabled: false },
} as const)
