import type { CssOptions } from '@stacksjs/ts-css/engine'
import type { ThemeRoleOverrides } from '@stacksjs/stx/theme-tokens'
import { readFileSync } from 'node:fs'

/**
 * Tipami's role tokens, read by STX on both web and native iOS/Android screens.
 *
 * Neutral surfaces and a soft black for text, so the only colour on a screen
 * is the photographs, the tangerine and the teal. Three rules the roles carry:
 *
 *   - A main button is `inverse` (ink in light, near-white in dark), never the
 *     accent: white on tangerine cannot reach a readable contrast.
 *   - `accent` is tangerine deep enough to be text; `accent-solid` is the
 *     brighter one a tile, a switch or a heart is filled with.
 *   - `info` is teal, for facts: a rating, a time, "open now", a text link.
 *
 * The web storefront declares the same palette as CSS variables in
 * public/assets/styles/storefront.css. Its page is white; a phone's is the cool grey a
 * grouped list sits on, with white cards.
 */
const theme: ThemeRoleOverrides = {
  roles: {
    'fg': { light: '#1c1c1e', dark: '#f5f5f6' },
    'fg-strong': { light: '#2c2c2e', dark: '#e8e8ea' },
    'fg-muted': { light: '#5f5f66', dark: '#b4b4bc' },
    'fg-soft': { light: '#5f5f66', dark: '#a3a3ab' },
    'fg-subtle': { light: '#73737c', dark: '#94949e' },

    'page': { light: '#f5f5f7', dark: '#161617' },
    'surface': { light: '#ffffff', dark: '#202022' },
    'surface-raised': { light: '#f1f1f3', dark: '#2a2a2d' },
    'surface-sunken': { light: '#ececef', dark: '#2a2a2d' },
    'panel': { light: '#ffffff', dark: '#202022' },
    'content': { light: '#f5f5f7', dark: '#161617' },
    'field': { light: '#ffffff', dark: '#262628' },
    'surface-hover': { light: '#f7f7f9', dark: '#28282b' },
    'surface-raised-hover': { light: '#e9e9ec', dark: '#333336' },
    'surface-sunken-hover': { light: '#e3e3e7', dark: '#333336' },
    'field-hover': { light: '#fafafb', dark: '#2e2e31' },

    'line': { light: '#e6e6ea', dark: '#2f2f33' },
    'line-strong': { light: '#d6d6dc', dark: '#45454a' },
    'line-hover': { light: '#b9b9c1', dark: '#5c5c63' },

    'link': { light: '#08695f', dark: '#5fd6ca' },
    'link-hover': { light: '#06524a', dark: '#86e2d9' },
    'inverse': { light: '#1c1c1e', dark: '#f5f5f6' },
    'inverse-ink': { light: '#ffffff', dark: '#1c1c1e' },

    'accent': { light: '#c8400b', dark: '#ff8a63' },
    'info': { light: '#08695f', dark: '#5fd6ca' },
    'danger': { light: '#b91c1c', dark: '#f87171' },
    'success': { light: '#0a6b47', dark: '#34d399' },
    'warning': { light: '#b45309', dark: '#fbbf24' },
    'secondary': { light: '#5f5f66', dark: '#d4d4d8' },

    'accent-solid': { light: '#c8400b', dark: '#ff7447' },
    'info-solid': { light: '#0f9185', dark: '#2ec4b6' },
    'danger-solid': { light: '#dc2626', dark: '#dc2626' },
    'success-solid': { light: '#0a6b47', dark: '#10b981' },
    'warning-solid': { light: '#b45309', dark: '#f59e0b' },
    'secondary-solid': { light: '#2c2c2e', dark: '#3a3a3d' },
    'accent-solid-hover': { light: '#e8501f', dark: '#ff8a63' },
    'info-solid-hover': { light: '#0c7a70', dark: '#4fd3c6' },
    'danger-solid-hover': { light: '#b91c1c', dark: '#dc2626' },
    'success-solid-hover': { light: '#0a6b47', dark: '#059669' },
    'warning-solid-hover': { light: '#b45309', dark: '#d97706' },
    'secondary-solid-hover': { light: '#1c1c1e', dark: '#4a4a4e' },

    'accent-ink': { light: '#ffffff', dark: '#1c1c1e' },
    'info-ink': { light: '#06302c', dark: '#06302c' },
    'danger-ink': { light: '#ffffff', dark: '#ffffff' },
    'success-ink': { light: '#ffffff', dark: '#06281b' },
    'warning-ink': { light: '#ffffff', dark: '#1c1c1e' },
    'secondary-ink': { light: '#ffffff', dark: '#f5f5f6' },

    'accent-soft': { light: '#fff0ea', dark: '#3a221a' },
    'accent-soft-ink': { light: '#c8400b', dark: '#ff8a63' },
    'info-soft': { light: '#e2f6f3', dark: '#17302d' },
    'info-soft-ink': { light: '#08695f', dark: '#5fd6ca' },
    'danger-soft': { light: '#fee2e2', dark: '#3b1518' },
    'danger-soft-ink': { light: '#991b1b', dark: '#fca5a5' },
    'success-soft': { light: '#dcf2e7', dark: '#122c21' },
    'success-soft-ink': { light: '#0a6b47', dark: '#6ee7b7' },
    'warning-soft': { light: '#fef3c7', dark: '#33250e' },
    'warning-soft-ink': { light: '#92400e', dark: '#fcd34d' },
    'secondary-soft': { light: '#f1f1f3', dark: '#2a2a2d' },
    'secondary-soft-ink': { light: '#5f5f66', dark: '#d4d4d8' },

    'danger-fg': { light: '#991b1b', dark: '#fecaca' },
    'danger-fg-subtle': { light: '#fca5a5', dark: '#ef4444' },
    'danger-line': { light: '#fca5a5', dark: '#b91c1c' },
    'danger-focus': { light: '#dc2626', dark: '#f87171' },
  },
  shapes: { control: '14px', panel: '22px' },
}

// Business covers and profile marks receive integer hues from the API.
const identityColors = Array.from({ length: 360 }, (_, hue) =>
  `[data-hue="${hue}"]{--h:${hue}}[data-hue-end="${hue}"]{--h2:${hue}}`).join('\n')

export default {
  ...theme,
  // Prefix storefront shortcuts to keep native STX theme roles intact.
  shortcuts: {
    'web-accent-action': '[accent-color:var(--action)]',
    'web-accent-ink': '[accent-color:var(--ink)]',
    'web-bg-accent': '[background:var(--accent)]',
    'web-bg-accent-soft': '[background:var(--accent-soft)]',
    'web-bg-action': '[background:var(--action)]',
    'web-bg-ink': '[background:var(--ink)]',
    'web-bg-ink-faint': '[background:var(--ink-faint)]',
    'web-bg-line': '[background:var(--line)]',
    'web-bg-market-surface': '[background:var(--market-surface)]',
    'web-bg-mint': '[background:var(--mint)]',
    'web-bg-mint-soft': '[background:var(--mint-soft)]',
    'web-bg-paper': '[background:var(--paper)]',
    'web-bg-paper-raised': '[background:var(--paper-raised)]',
    'web-bg-paper-sunken': '[background:var(--paper-sunken)]',
    'web-bg-sel': '[background:var(--sel)]',
    'web-border-accent': '[border-color:var(--accent)]',
    'web-border-line': '[border-color:var(--line)]',
    'web-bordered-control': '[border:1px_solid_var(--control-rim)]',
    'web-bordered-panel': '[border:1px_solid_var(--line)]',
    'web-bordered-mint': '[border:1px_solid_var(--mint-ink)]',
    'web-bordered-selected': '[border:1px_solid_var(--sel)]',
    'web-bordered-top': '[border-top:1px_solid_var(--line)]',
    'web-shadow-card': '[box-shadow:var(--shadow-card)]',
    'web-shadow-rest': '[box-shadow:var(--shadow-rest)]',
    // Words take the readable tone of the accent; an icon wearing the class keeps the brand one.
    'web-text-accent': '[color:var(--accent-text)] [&:is(i)]:[color:var(--accent)]',
    'web-icon-accent': '[color:var(--accent)]',
    'web-text-action': '[color:var(--action)]',
    'web-text-action-ink': '[color:var(--action-ink)]',
    'web-text-field': '[color:var(--field)]',
    'web-text-info': '[color:var(--info)]',
    'web-text-info-fill': '[color:var(--info-fill)]',
    'web-text-ink': '[color:var(--ink)]',
    'web-text-ink-soft': '[color:var(--ink-soft)]',
    'web-text-line': '[color:var(--line)]',
    'web-text-mint-ink': '[color:var(--mint-ink)]',
    'web-text-paper': '[color:var(--paper)]',
    'web-text-paper-raised': '[color:var(--paper-raised)]',
    'web-text-sel-ink': '[color:var(--sel-ink)]',
  },
  preflights: [
    { getCSS: () => identityColors },
    { getCSS: () => readFileSync(new URL('../resources/views/dashboard/marketplace.css', import.meta.url), 'utf8') },
  ],
  content: [
    './resources/**/*.{stx,html}',
    './node_modules/@stacksjs/defaults/resources/views/**/*.{stx,html}',
    './node_modules/@stacksjs/defaults/resources/components/**/*.{stx,html}',
    './storage/framework/core/error-handling/src/views/**/*.{stx,html}',
  ],
  /*
   * Icons whose class is built at runtime from data (`'i-hugeicons-' + card.icon`,
   * a business's cuisine, a tile's kind). No scanner can see those names, so
   * they are listed here and generated for every page. This used to be a
   * hidden <div> of <i> tags in the document <head>, where a div is invalid.
   */
  safelist: [
    'restaurant-01', 'coffee-01', 'plant-01', 'bread-01', 'shopping-basket-01', 'drink',
    'sushi-01', 'noodles', 'rice-bowl-01', 'pizza-01', 'hamburger-01', 'egg-fried',
    'taco-01', 'fish-food', 'shellfish', 'steak', 'salad', 'organic-food',
    'vegetarian-food', 'ice-cream-01', 'tea', 'croissant', 'carrot', 'apple-01',
    'french-fries-01', 'cheese', 'user-circle', 'google', 'apple', 'github',
    'facebook-01', 'bookmark-02', 'delivery-truck-01', 'star', 'money-bag-02', 'checkmark-circle-02',
    'favourite', 'plus-sign', 'minus-sign', 'target-02', 'arrow-expand-01', 'cancel-01',
    'maps-location-01', 'pot-01', 'tick-02', 'thumbs-up', 'arrow-down-01', 'money-03',
    'time-04', 'sort-by-down-01', 'leaf-01', 'store-01', 'flash', 'mail-01',
    'navigation-03', 'help-circle', 'clock-01', 'search-01', 'location-01', 'bicycle-01',
    'home-01', 'dashboard-square-01', 'menu-01', 'shopping-bag-02', 'user-add-01', 'compass-01',
    'package', 'discount-tag-01',
  ].map(name => `i-hugeicons-${name}`),
  minify: process.env.NODE_ENV === 'production',
} satisfies CssOptions & ThemeRoleOverrides
