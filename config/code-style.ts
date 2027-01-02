import type { PickierOptions } from 'pickier'

const config: PickierOptions = {
  format: {
    extensions: ['ts', 'js', 'stx', 'json', 'yaml', 'md'],
    indent: 2,
    quotes: 'single',
    semi: false,
  },

  rules: {
    // TypeScript rules
    noDebugger: 'off',
    noConsole: 'off',
  },

  pluginRules: {
    // Match the framework's STX policy for shared dashboard and app templates.
    'stx/require-for-key': 'warn',
    'pickier/no-handrolled-migrations': ['error', {
      allowDataMigrations: true,
      // Schema history through 975f3b203, before this rule shipped here.
      // The ledger tracks names only. Never rewrite these
      // files or label them as generated. New schema changes come from models.
      allow: [
        '0000000331-add-dispatch-kitchen-safety-columns.sql',
        '0000000332-create-issues-and-substitutions-tables.sql',
        '0000000333-create-social-waitlist-loyalty-tables.sql',
        '0000000334-create-group-order-shares-table.sql',
        '0000000335-create-kitchen-messages-table.sql',
        '0000000336-add-kitchen-escalated-at-column.sql',
        '0000000337-create-order-referrals-table.sql',
        '1796257791546-backfill-reviewed-los-angeles-place-identities.sql',
        '1796258896692-link-reviewed-legacy-los-angeles-map-identities.sql',
        '1796274189009-social-checkins-notifications-dietary.sql',
        '1796274189011-partner-inquiries.sql',
        '1796274189016-surplus-story-merchant-referrals.sql',
        '1796274189025-recurring-surplus-qr-ledger.sql',
        '1796411200000-create-reservations-and-dining-metadata.sql',
        '1796411200001-alter-taggables-order-column.sql',
        '1796411200002-add-performance-indexes.sql',
        '1797759037091-create-orders-delivery-address-key-index.sql',
        '1797759071952-add-review-reason-to-order-issues.sql',
        '1797759749904-add-membership-pass-billing.sql',
        '1797760411960-create-promo-redemptions.sql',
        // Added columns on a table no model owns. Giving it a model now would
        // rebuild the live table, so it keeps to plain ALTERs like 0000000332.
        '1797966000000-alter-order_substitutions-columns.sql',
        // The same, for order_issues, curated_list_items, membership_passes and kitchen_messages.
        '1798070400000-add-refund-attempt-to-order-issues.sql',
        '1798070400011-create-curated-list-items-business-index.sql',
        '1798071000000-add-cancel-at-period-end-to-membership-passes.sql',
        '1798071000001-add-send-key-to-kitchen-messages.sql',
        '1798071000003-create-push-device-kitchens.sql',
        '1798071000004-skip-announcing-old-kitchen-orders.sql',
        '1798071000005-add-waitlist-and-pass-foreign-keys.sql',
        // Keep the original five expression indexes in the immutable migration history.
        '1797760411982-create-time-ordered-indexes.sql',
      ],
    }],
    // Disable regexp rules that cause false positives on route definitions
    'regexp/no-unused-capturing-group': 'off',
    'regexp/no-super-linear-backtracking': 'off',
    'regexp/optimal-quantifier-concatenation': 'off',
    // Disable style rules that conflict with common patterns or generated code
    'style/brace-style': 'off',
    'style/max-statements-per-line': 'off',
    'style/quotes': 'off',
    'indent': 'off',
    'quotes': 'off',
    // Where a template breaks its lines is the author's call: these five were
    // 9,700 warnings that hid the ones worth reading, and in stx a moved line
    // break can change the spacing between inline elements.
    'stx/html-indent': 'off',
    'stx/max-attributes-per-line': 'off',
    'stx/element-newline': 'off',
    'stx/first-attribute-linebreak': 'off',
    'stx/html-closing-bracket-newline': 'off',
    // It reads one file, so it calls an import unused that an included partial
    // uses, and `lint:fix` would then delete it and break the page.
    'stx/no-unused-script-imports': 'off',
    // Both misread stx: the first takes a comment for an expression, and the
    // second asks <Button> and the native buttons for a type they set
    // themselves. tests/unit/form-buttons.test.ts holds what it is there for.
    'stx/mustache-interpolation-spacing': 'off',
    'stx/prefer-button-type': 'off',
    // TypeScript rules
    'ts/no-top-level-await': 'off',
    // Console is intentional in this codebase
    'no-console': 'off',
    // Markdown rules — docs are authored prose, not code
    'markdown/heading-increment': 'off',
    'markdown/no-empty-links': 'off',
    'markdown/link-image-style': 'off',
    'markdown/single-title': 'off',
    'markdown/no-multiple-blanks': 'off',
    'markdown/no-reversed-links': 'off',
    'markdown/no-emphasis-as-heading': 'off',
    'markdown/fenced-code-language': 'off',
    'markdown/descriptive-link-text': 'off',
    'markdown/table-column-count': 'off',
    'markdown/no-duplicate-heading': 'off',
    'markdown/heading-style': 'off',
    'markdown/blanks-around-headings': 'off',
    'markdown/no-bare-urls': 'off',
    'markdown/reference-links-images': 'off',
    'markdown/link-image-reference-definitions': 'off',
    'markdown/code-fence-style': 'off',
    'markdown/blanks-around-fences': 'off',
    'markdown/blanks-around-lists': 'off',
    'markdown/blanks-around-tables': 'off',
    'markdown/ul-style': 'off',
    'markdown/ul-indent': 'off',
    'markdown/ol-prefix': 'off',
    'markdown/list-indent': 'off',
    // publint rules — workspace packages build dist/ on demand, so these
    // checks generate noise on a fresh checkout. Re-enable when shipping.
    'publint/file-does-not-exist': 'off',
    'publint/exports-types-should-be-first': 'off',
    'publint/use-type': 'off',
    'publint/has-module-but-no-exports': 'off',
    'publint/exports-missing-root-entrypoint': 'off',
    'publint/file-invalid-format': 'off',
    'publint/bin-file-not-executable': 'off',
    'publint/module-should-be-esm': 'off',
    // We use string concat readably in some places — preserve dev intent.
    'general/prefer-template': 'off',
    'pickier/prefer-template': 'off',
    // The buddy plugin shell deliberately uses `eval "$cmd"` to pass arbitrary
    // user-typed sub-commands through to bun. Block it project-wide rather
    // than scattering per-file disables.
    'shell/no-eval': 'off',
  },

  ignores: [
    '**/fixtures/**',
    '**/coverage/**',
    '**/temp/**',
    // Build caches and vendored deps — never user-editable source
    '**/cache/**',
    '**/storage/framework/cache/**',
    '**/storage/framework/auto-imports/**',
    // Copied from the installed Stacks, which lints them. A fix here would be
    // undone by the next upgrade.
    '**/storage/framework/defaults/**',
    '**/storage/framework/frontend-dist/**',
    '**/storage/framework/mobile/**',
    '**/storage/framework/server/storage/**',
    '**/.bunpress/**',
    '**/docs/deps/**',
    // Generated scaffolds copied into pantry — out of project control
    '**/pantry/**',
    // Bundled by `buddy build:splathash` from the installed package, minified,
    // and served as-is. Linting it reports on somebody else's minifier.
    '**/public/js/**',
  ],
}

export default config
