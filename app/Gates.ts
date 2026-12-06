import type { GateUser } from '@stacksjs/auth'
import { defineGates } from '@stacksjs/auth'
import { can, viewerFor } from './Actions/Account/access'

/**
 * Authorization Gates Configuration
 *
 * Delegates gate checks to Tipami's canonical RBAC + team ownership model
 * (`app/Actions/Account/access.ts`) instead of starter email-domain checks.
 */
export default defineGates({
  gates: {
    /** Check if user can access admin marketplace controls */
    'access-admin': async (user: GateUser | null) => {
      const viewer = await viewerFor(user?.id != null ? Number(user.id) : null)
      return can(viewer, 'markets.manage')
    },

    /** Check if user can edit marketplace-wide settings */
    'edit-settings': async (user: GateUser | null) => {
      const viewer = await viewerFor(user?.id != null ? Number(user.id) : null)
      return can(viewer, 'markets.manage')
    },

    /** Check if user can view the operator dashboard */
    'view-dashboard': async (user: GateUser | null) => {
      const viewer = await viewerFor(user?.id != null ? Number(user.id) : null)
      return viewer !== null && (
        can(viewer, 'markets.manage')
        || can(viewer, 'business.manage')
        || can(viewer, 'business.board')
      )
    },
  },

  /**
   * Policy mappings
   *
   * Map model names to their policy classes. Policy files live in
   * `app/Policies/`, or in the framework defaults behind it. Both halves are
   * checked: the key names a model that exists, the value a policy that does.
   *
   * A policy whose file is named `<Model>Policy.ts` is picked up by convention
   * and does not need an entry here. An entry WINS over the convention, which
   * is the point of writing one.
   *
   * @example
   * // Simple mapping (uses PostPolicy for the Post model)
   * Post: 'PostPolicy',
   *
   * // Or with config:
   * Post: {
   *   policy: 'PostPolicy',
   *   model: 'Post',
   * },
   */
  policies: {
    // Post: 'PostPolicy',
    // User: 'UserPolicy',
    // Comment: 'CommentPolicy',
  },

  /**
   * Before callbacks
   *
   * Run before any gate/policy check. Return true to allow,
   * false to deny, or null to continue to the actual check.
   */
  before: [
    // Example: Super admin bypass
    // (user) => {
    //   if (user?.role === 'super-admin')
    //     return true // Allow everything for super admins
    //   return null // Continue to normal checks
    // },
  ],

  /**
   * After callbacks
   *
   * Run after gate/policy checks. Returning a boolean overrides the result;
   * returning nothing keeps it.
   */
  after: [
    // Example: Log all authorization checks
    // (user, ability, result) => {
    //   console.log(`User ${user?.id} ${result ? 'allowed' : 'denied'} for ${ability}`)
    // },
  ],
})
