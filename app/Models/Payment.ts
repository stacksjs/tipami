import FrameworkPayment from '@stacksjs/defaults/app/Models/commerce/Payment.ts'
import { extendModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default extendModel(FrameworkPayment, {
  // Buyers read what they paid on their receipts. The raw rows carry the
  // provider's identifiers and the instrument's fingerprint.
  traits: {
    useApi: { uri: 'payments', routes: ['index', 'show'], middleware: ['auth', 'role:admin'] },
  },
  attributes: {
    // When Tipami first verified the captured amount with the provider.
    providerCapturedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    // The provider's fingerprint of the card or bank account that paid, the
    // same for every payment from one instrument. Read to recognise one buyer
    // behind several accounts when scoring support claims and referrals.
    paymentFingerprint: { nullable: true, validation: { rule: schema.string().max(64) } },
  },
  indexes: [
    { name: 'payments_order_id_index', columns: ['order_id'] },
    { name: 'payments_payment_fingerprint_index', columns: ['payment_fingerprint'] },
  ],
})
