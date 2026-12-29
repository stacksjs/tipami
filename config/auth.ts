import type { AuthConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Authentication Configuration**
 *
 * This configuration defines all of your authentication options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  enabled: true,

  /**
   * The authentication guard to use for your application.
   */
  default: 'api',

  /**
   * The authentication guards available for your application.
   */
  guards: {
    api: {
      driver: 'token',
      provider: 'users',
    },
  },

  /**
   * The authentication providers available for your application.
   */
  providers: {
    users: {
      driver: 'database',
      table: 'users',
    },
  },

  /**
   * The username field used for authentication.
   */
  username: env.AUTH_USERNAME_FIELD || 'email',

  /**
   * The password field used for authentication.
   */
  password: env.AUTH_PASSWORD_FIELD || 'password',

  /**
   * Access-token expiry in milliseconds (default: 1 hour).
   *
   * Access tokens are deliberately short-lived: a leaked bearer (logs,
   * proxy, browser storage) is then usable for an hour, not a month. The
   * paired refresh token (`refreshTokenExpiry`) carries the long-lived
   * session and is rotated on use, so UX is unaffected.
   */
  tokenExpiry: env.AUTH_TOKEN_EXPIRY || 60 * 60 * 1000,

  /**
   * Refresh-token expiry in milliseconds (default: 30 days). This is the
   * long-lived credential exchanged for fresh access tokens.
   */
  refreshTokenExpiry: env.AUTH_REFRESH_TOKEN_EXPIRY || 30 * 24 * 60 * 60 * 1000,

  /**
   * The token rotation time in hours (default: 24 hours).
   */
  tokenRotation: env.AUTH_TOKEN_ROTATION || 24,

  /**
   * The token abilities that are granted by default.
   */
  defaultAbilities: ['*'],

  /**
   * The token name used when creating new tokens.
   */
  defaultTokenName: 'auth-token',

  /**
   * Password reset configuration.
   */
  passwordReset: {
    /**
     * Where the link in the mail leads: resources/views/reset-password.stx.
     * The token and the address are in the fragment, so they reach no server
     * log and no Referer header. The page posts them to /password/reset.
     */
    url: '/reset-password#token={token}&email={email}',

    /**
     * Token expiration time in minutes.
     * After this time, the reset link becomes invalid.
     *
     * @default 60
     */
    expire: env.AUTH_PASSWORD_RESET_EXPIRE ||60,

    /**
     * Throttle time in seconds between password reset requests.
     * Users must wait this long before requesting another reset email.
     *
     * @default 60
     */
    throttle: env.AUTH_PASSWORD_RESET_THROTTLE ||60,
  },

  /**
   * Magic-link (passwordless) sign-in. Off by default; parent-portal style
   * apps flip it on so low-friction audiences never need a password.
   */
  magicLink: {
    enabled: false,

    /**
     * Link expiration time in minutes.
     *
     * @default 15
     */
    expire: 15,

    /**
     * Render a "Continue" button instead of auto-submitting the consume
     * request on the interstitial page.
     *
     * @default false
     */
    confirmInteraction: false,

    /**
     * Where a consumed link lands when the send didn't say.
     *
     * @default '/'
     */
    redirectDefault: '/',
  },

  /**
   * Runs inside an account's erasure, before the models' own rows go: clears
   * the tables no model declares. See app/Actions/Account/personal-tables.ts.
   */
  beforeUserDelete: async (userId) => {
    const { erasePersonalTables } = await import('../app/Actions/Account/personal-tables')
    await erasePersonalTables(userId)
  },

  /**
   * Stacks native audited support viewing ("View as restaurant or user").
   *
   * Lets verified platform administrators (`admin` in `web` + `super-admin` in
   * `platform`) inspect any eligible restaurant, farm, kitchen, courier, or
   * customer account in strictly read-only mode (`GET`-only, 15-minute
   * revocable cookie, hash-chained audit trail in `auth_privileged_audits`).
   */
  impersonation: {
    enabled: true,
    eligible: async (userId) => {
      const { isImpersonationAccountEligible } = await import('../app/Actions/Account/impersonation')
      return await isImpersonationAccountEligible(userId)
    },
    workspaceId: async (request, subjectId) => {
      const { resolveImpersonationWorkspaceId } = await import('../app/Actions/Account/impersonation')
      return await resolveImpersonationWorkspaceId(request, subjectId)
    },
  },
} satisfies AuthConfig
