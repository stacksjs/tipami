import type { ServerConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'
import { dashboardOrigin } from './dashboard'
import site from './site'

/**
 * **Server Configuration**
 *
 * This configuration defines how the views server behaves in the split
 * views/API topology, shared by `buddy dev` and `buddy serve`. Because Stacks
 * is fully-typed, you may hover any of the options below and the definitions
 * will be provided. In case you have any questions, feel free to reach out via
 * Discord or GitHub Discussions.
 */
export default {
  /**
   * **API Proxy**
   *
   * The views server renders stx pages and forwards everything else to the API
   * process. By default "everything else" means the `/api/**` prefix plus the
   * mutating verbs (POST/PUT/PATCH/DELETE), which never match a page render.
   *
   * A plain `GET` route declared at the root on the API process is therefore
   * not reachable unless you say so here. That is what these options are for:
   *
   * ```ts
   * proxy: {
   *   paths: ['/health', '/me'],
   *   prefixes: ['/oauth/'],
   * }
   * ```
   *
   * `buddy dev` prints the effective rules at boot, so you can see what will
   * be forwarded without guessing at a 404.
   *
   * One caveat worth knowing before you add a path: stx runs its request hook
   * before static file serving, so a path listed here shadows a `public/` file
   * of the same name. Listing `/script.js` makes `public/script.js`
   * unreachable.
   */
  proxy: {
    prefixes: [],
    paths: ['/up', '/health', '/auth/google', '/auth/google/callback', '/auth/apple', '/auth/apple/callback', '/.well-known/assetlinks.json'],
  },

  /**
   * **Redirects**
   *
   * Old URLs and where they go now. Every site that replaces an older one
   * inherits its URLs — they are in search indexes, in other people's links,
   * and on printed material — and a 301 is the only thing that carries their
   * standing across to the new page.
   *
   * ```ts
   * redirects: {
   *   '/old-page': '/new-page',
   *   '/summer-sale': { to: '/specials', status: 302 },
   *   '/docs': { to: 'https://docs.example.com', preserveQuery: false },
   * }
   * ```
   *
   * A rule written as `/section/*` claims that subtree instead, appending
   * whatever followed the prefix to the target — `'/dashboard/*':
   * 'https://dash.example.com'` sends `/dashboard/events/42` to
   * `https://dash.example.com/events/42`. It is the one wildcard form there
   * is: moving a section whose pages are dynamic cannot be written as a list
   * of exact rules. An exact rule always wins over a subtree one.
   *
   * Matching is otherwise exact on the path, ignoring a trailing slash, and the query
   * string is carried over unless you say otherwise. Rules are answered before
   * a page is looked for and before `public/` is searched, so — as with
   * `proxy.paths` — a rule shadows a static file of the same name. Anything
   * under `/api/` is ignored, and a rule pointing at itself is dropped rather
   * than looping the browser.
   *
   * `buddy dev` prints the effective rules at boot.
   */
  redirects: {
    // The sources page was also served, byte for byte, at /attribution. One
    // address keeps one canonical page; the other keeps working through this.
    ...Object.fromEntries(['', ...site.i18n.locales.map(locale => `/${locale}`)]
      .map(prefix => [`${prefix}/attribution`, `${prefix}/data-sources`])),
    ...(env.APP_ENV === 'production' ? { '/dashboard/marketplace': `${dashboardOrigin}/marketplace` } : {}),
  },

  /**
   * **Security headers**
   *
   * Rendered pages carry `X-Frame-Options: SAMEORIGIN`,
   * `X-Content-Type-Options: nosniff` and
   * `Referrer-Policy: strict-origin-when-cross-origin`, the same three the
   * API already sent. None of them can be set from a template:
   * `X-Frame-Options` has no `<meta>` equivalent, and CSP `frame-ancestors`
   * is ignored when set that way.
   *
   * `embeddable` lists the paths another origin is allowed to frame. Those
   * paths omit `X-Frame-Options` and keep everything else:
   *
   * ```ts
   * security: {
   *   embeddable: ['/embed/', '/share/card'],
   * }
   * ```
   *
   * An entry ending in `/` is a prefix, anything else is an exact path.
   * `buddy dev` and `buddy serve` both print the list at boot, because a page
   * that can be framed is a deliberate exception worth seeing.
   *
   * `csp` is report-only: browsers check pages against the policy and post
   * what it would have blocked to `/api/csp-report`, and nothing is blocked.
   * It names what pages load from elsewhere, which is Stripe alone (map tiles
   * and photos come through this origin). Enforce it, by dropping
   * `reportOnly`, once the log has stayed quiet through real checkouts.
   *
   * Inline scripts and `eval` are allowed because stx pages carry some twenty
   * of the first without a nonce and compile their bindings with the second;
   * without them every page view would report itself thirty times. So this
   * does not stop a script injected into the markup. It stops one loaded from
   * elsewhere, data posted elsewhere, and the site being framed.
   *
   * `Strict-Transport-Security` is sent when `APP_URL` is a public HTTPS
   * address, and never on localhost, where it would pin the host for a year.
   *
   * `STACKS_SECURITY_HEADERS_DISABLE=true` turns the whole set off, for a
   * deployment behind a proxy that injects its own.
   */
  security: {
    embeddable: [],
    csp: {
      reportOnly: true,
      reportUri: '/api/csp-report',
      directives: {
        'script-src': ['\'self\'', '\'unsafe-inline\'', '\'unsafe-eval\'', 'https://js.stripe.com', 'https://*.js.stripe.com'],
        'connect-src': ['\'self\'', 'https://api.stripe.com'],
        'frame-src': ['https://js.stripe.com', 'https://*.js.stripe.com', 'https://hooks.stripe.com'],
        'form-action': ['\'self\'', 'https://checkout.stripe.com'],
        // The map decodes its tiles in a worker built from a blob.
        'worker-src': ['\'self\'', 'blob:'],
      },
    },
  },
} satisfies ServerConfig
