import type { SaasConfig } from '@stacksjs/types'

/**
 * **Subscription plans**
 *
 * Tipami sells no subscription plans through the framework's SaaS billing:
 * buyers pay per order, and the Co-op Pass and farm shares are billed by the
 * app itself (`app/Actions/Loyalty/membership-pass.ts`,
 * `app/Actions/Csa/billing.ts`). The empty lists are deliberate. Left out,
 * the framework's samples would apply ("Stacks Hobby" and "Stacks Pro" plans
 * and products, a SUMMER2024 coupon), and `buddy stripe:setup` would create
 * them in the Stripe account.
 */
export default {
  plans: [],
  coupons: [],
  products: [],
} satisfies SaasConfig
