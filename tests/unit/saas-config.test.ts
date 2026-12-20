import { describe, expect, test } from 'bun:test'
import { config, overridesReady } from '@stacksjs/config'

/**
 * Tipami bills nothing through the framework's SaaS plans. An app that leaves
 * them out inherits the framework's samples, and `buddy stripe:setup` creates
 * those in the Stripe account, so config/saas.ts empties each list.
 */
describe('config/saas.ts', () => {
  test('declares no plans, coupons or products, so none of the framework samples apply', async () => {
    await overridesReady
    expect(config.saas.plans).toEqual([])
    expect(config.saas.coupons).toEqual([])
    expect(config.saas.products).toEqual([])
  })
})
