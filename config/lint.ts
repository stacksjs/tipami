import type { LintConfig } from '@stacksjs/types'

/**
 * Lint configuration.
 *
 * Code style lives in `config/code-style.ts` (pickier's own options). This file
 * holds the checks Stacks runs on top of it - today, the stx conformance
 * checks behind `buddy lint --stx`.
 *
 * The baselines are a ratchet. A number is a DEBT, not a target: going above
 * one fails, and dropping below one is reported too, so a cleared violation has
 * to be recorded rather than quietly banked. Every non-zero entry names what
 * clears it.
 */
const config: LintConfig = {
  stx: {
    // These fragments supply the complete document for their entry views.
    // STX inserts includes after resolving layout directives, so the entry
    // views declare @nolayout and the included fragments keep only HTML.
    doctypeExempt: [
      'resources/partials/data-sources-page.stx',
      'resources/partials/policy-page.stx',
      'resources/partials/table-session.stx',
      'resources/views/layouts/marketing.stx',
    ],
    baselines: {
      // Held at zero - each of these breaks a page or silently drops content.
      'comment-landmine': 0,
      'dist-component-error': 0,
      'dist-layout-published': 0,
      'dist-path-leak': 0,
      'doctype-no-nolayout': 0,
      'plain-internal-anchor': 0,
      'script-tag-balance': 0,
      'strict-lint': 0,
      'unmanaged-timer': 0,

      // config/ui.ts pins root. Strict validation and pagesDir still need
      // their own dev and build verification.
      'stx-config-keys': 2,

      // The bundled mobile offline page embeds its stylesheet so it can
      // render when the storefront and its assets are unreachable.
      'style-block': 1,

      // coming-soon.stx and index.stx are still imperative.
      'dom-guard': 3,

      // Live rating and activity measurements (10), floor rows and coordinates
      // (2), and the checkout countdown (1). Static styles belong in utilities.
      'inline-style-attr': 13,

    },
  },
}

export default config
