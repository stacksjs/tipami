import type { SecurityConfig } from '@stacksjs/types'

/**
 * **Security**
 *
 * This configuration defines the security options of your application. Because Stacks is fully-typed, you may
 * hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  api: {
    /**
     * The models whose generated REST API is published, all of them for
     * administrators only. The site and the apps use the routes in `routes/`,
     * so a model that is not named here publishes nothing: adding `useApi` to
     * a model, or extending a framework model that has it, opens no route until
     * somebody decides so here. `tests/unit/dashboard-access.test.ts` holds
     * every name to the administrator role.
     */
    models: [
      'BusinessReview', 'Category', 'Coupon', 'Courier', 'CsaPlan', 'Customer',
      'DeliveryRoute', 'DeliveryStop', 'LedgerEntry', 'Payment', 'Product', 'ReviewVote',
    ],
  },

  /**
   * An AWS WAF, built from these settings when the app is deployed to AWS.
   * Tipami runs on a Hetzner server, where nothing reads them, so it is off
   * rather than claiming a protection that is not there. What does protect the
   * app: `.rateLimit()` on every write route (`tests/unit/rate-limits.test.ts`
   * holds that), the sign-in lockout, the ports in `config/cloud.ts`, and the
   * rules on the domain at Cloudflare.
   */
  firewall: {
    enabled: false,
    countryCodes: [],
    ipAddresses: [],
    rateLimitPerMinute: 100,
    useIpReputationLists: false,
    useKnownBadInputsRuleSet: false,
    queryString: [],
    httpHeaders: [],
  },
} satisfies SecurityConfig
