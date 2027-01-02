import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'WaitlistEntry',
  table: 'waitlist_entries',
  belongsTo: [
    { model: 'Business', onDelete: 'cascade' },
    { model: 'Customer', onDelete: 'set null' },
    { model: 'Table', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'waitlist_entries_business_status_idx', columns: ['business_id', 'status'] },
    { name: 'waitlist_entries_status_notified_instant_index', columns: ['status', 'notified_at'], expressions: { notified_at: 'julianday' } },
  ],
  attributes: {
    uuid: { required: true, unique: true, validation: { rule: schema.string() } },
    businessId: { required: true, validation: { rule: schema.number().min(1) } },
    customerId: { nullable: true, validation: { rule: schema.number().min(1) } },
    guestName: { required: true, validation: { rule: schema.string() } },
    partySize: { required: true, default: 2, validation: { rule: schema.number().min(1) } },
    contactPhone: { required: true, default: '', validation: { rule: schema.string() } },
    quotedWaitMinutes: { required: true, default: 15, validation: { rule: schema.number().min(0) } },
    status: { required: true, default: 'waiting', validation: { rule: schema.string() } },
    tableId: { nullable: true, validation: { rule: schema.number().min(1) } },
    notifiedAt: { nullable: true, validation: { rule: schema.timestamp() } },
    seatedAt: { nullable: true, validation: { rule: schema.timestamp() } },
    createdAt: { nullable: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
    updatedAt: { nullable: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
  },
  dashboard: { enabled: false },
} as const)
