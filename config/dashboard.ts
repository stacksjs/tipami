import type { DashboardConfig } from '@stacksjs/types'
import process from 'node:process'

export const dashboardDomain = String(process.env.DASHBOARD_DOMAIN || 'smakelo-ops.stacksjs.com')
export const dashboardOrigin = `https://${dashboardDomain}`
export const dashboardLanguages = [
  { code: 'en', name: 'English' },
  { code: 'de', name: 'Deutsch' },
  { code: 'nl', name: 'Nederlands' },
]

/**
 * **Dashboard Configuration**
 *
 * Controls which sections render in the `buddy dev --dashboard` sidebar.
 * Each section defaults to enabled — flip a flag to `false` here to hide
 * a section that this project doesn't use.
 *
 * Common cases:
 *
 *   • A non-commerce app removes the Commerce section (and its categorized
 *     model rows) by setting `commerce.enabled: false`.
 *
 *   • A project with no newsletter hides the built-in Subscribers row in
 *     the Data section by setting `data.subscribers.enabled: false`. The
 *     Data section itself stays — that's where every userland model under
 *     `app/Models/` is auto-listed, and you always want to see those.
 */
/*
 * Who reaches which part of the dashboard.
 *
 * `demo-operator` is the published demo identity (see app/Permissions.ts and
 * app/Actions/Account/demo-scope.ts): it may sign in here and work the
 * marketplace screens, whose routes confine it to the demo's own data. The
 * framework's generic surfaces cannot do that, so it stays off them:
 *
 *   - `/models` reads and writes every row of every model (partner inquiries,
 *     users, orders, payments), with no notion of which rows are the demo's.
 *   - `/dashboard` serves the home feed, which names recently registered
 *     people, and the activity log and settings.
 *   - `/api/monitoring` holds error reports, which carry request details, and
 *     lets the caller resolve or delete them.
 *
 * `/api/analytics` is aggregate traffic and sales figures with nobody in
 * them, and it is also what admits the demo operator to the dashboard at all:
 * the dashboard server lets in anybody holding a role named in `access`.
 */
const marketplaceRoles = ['admin', 'demo-operator']
const frameworkAdminRoles = ['admin']

export default {
  enabled: true,
  i18n: {
    locales: dashboardLanguages.map(language => language.code),
    defaultLocale: 'en',
  },

  access: {
    '/ai': frameworkAdminRoles,
    '/api/analytics': marketplaceRoles,
    '/api/commerce': frameworkAdminRoles,
    '/api/data': frameworkAdminRoles,
    '/api/marketing': frameworkAdminRoles,
    '/api/monitoring': frameworkAdminRoles,
    '/api/notifications': frameworkAdminRoles,
    '/api/queries': frameworkAdminRoles,
    '/api/settings': frameworkAdminRoles,
    '/cms': frameworkAdminRoles,
    '/dashboard': frameworkAdminRoles,
    '/dashboard/cms': frameworkAdminRoles,
    '/dashboard/commerce': frameworkAdminRoles,
    '/deployments': frameworkAdminRoles,
    '/infrastructure': frameworkAdminRoles,
    '/jobs': frameworkAdminRoles,
    '/library': frameworkAdminRoles,
    '/models': frameworkAdminRoles,
    '/payments': frameworkAdminRoles,
    '/queue': frameworkAdminRoles,
    '/queues': frameworkAdminRoles,
    '/realtime': frameworkAdminRoles,
    '/releases': frameworkAdminRoles,
    '/voide': frameworkAdminRoles,
  },

  nav: [
    {
      title: 'Marketplace',
      titleKey: 'marketplace.navigation.title',
      items: [
        { label: 'Operations', labelKey: 'admin.title', href: '/marketplace', icon: 'activity', roles: marketplaceRoles },
        { label: 'Orders', labelKey: 'nav.orders', href: '/models/order', icon: 'orders', roles: frameworkAdminRoles },
        { label: 'Delivery issues', labelKey: 'marketplace.delivery_issues', href: '/marketplace?section=deliveryIssues', icon: 'alert-02', roles: marketplaceRoles },
        { label: 'Order support', labelKey: 'support_queue.title', href: '/marketplace?section=orderSupport', icon: 'document', roles: marketplaceRoles },
        { label: 'Payment review', labelKey: 'marketplace.payment_review_title', href: '/marketplace?section=paymentReview', icon: 'credit-card', roles: marketplaceRoles },
        { label: 'Courier coverage', labelKey: 'marketplace.coverage_title', href: '/marketplace?section=coverage', icon: 'bicycle-01', roles: marketplaceRoles },
        { label: 'Business listings', labelKey: 'marketplace.navigation.listings', href: '/marketplace?section=listings', icon: 'cart', roles: marketplaceRoles },
        { label: 'Claims', labelKey: 'claims.title', href: '/marketplace?section=claims', icon: 'document', roles: marketplaceRoles },
        { label: 'Markets', labelKey: 'marketplace.markets', href: '/marketplace?section=markets', icon: 'globe', roles: marketplaceRoles },
        { label: 'Couriers', labelKey: 'marketplace.navigation.couriers', href: '/models/courier', icon: 'user', roles: frameworkAdminRoles },
        { label: 'Delivery routes', labelKey: 'marketplace.navigation.delivery_routes', href: '/models/delivery-route', icon: 'truck', roles: frameworkAdminRoles },
        { label: 'Rescue bags', labelKey: 'tipami_features.dash_tab_rescue', href: '/models/surplus-bag', icon: 'leaf', roles: frameworkAdminRoles },
        { label: 'Partner inquiries', labelKey: 'marketplace.navigation.partner_inquiries', href: '/models/partner-inquiry', icon: 'document', roles: frameworkAdminRoles },
        { label: 'Merchant referrals', labelKey: 'marketplace.navigation.merchant_referrals', href: '/models/merchant-referral', icon: 'gift', roles: frameworkAdminRoles },
        { label: 'Marketplace settings', labelKey: 'marketplace.navigation.settings', href: '/models/marketplace-setting', icon: 'settings', roles: frameworkAdminRoles },
      ],
    },
  ],

  sections: {
    library: { enabled: false },
    content: { enabled: false },
    commerce: { enabled: true },
    marketing: { enabled: true },
    analytics: { enabled: true },
    management: { enabled: true },
    utilities: { enabled: true },
    data: {
      // Basic built-in rows. Disable any you don't need; your userland
      // models in `app/Models/` always appear regardless of these flags.
      dashboard: { enabled: true },
      activity: { enabled: true },
      users: { enabled: true },
      teams: { enabled: true },
      subscribers: { enabled: true },
      allModels: { enabled: true },
    },
  },

  // CI tracking — ports the standalone repo-dashboard into the dashboard
  // (stacksjs/stacks#1844). Off by default; opt in by listing orgs and
  // setting GITHUB_TOKEN in .env.
  ci: {
    enabled: false,
    orgs: [],
    runnerCapDefault: 20,
    // Failing-CI notifications (stacksjs/stacks#1849). Off by default;
    // turn on to get pinged every time main goes red. Defaults to the
    // `chat` channel (Slack via webhook) so projects that have no
    // explicit recipient list still get notifications out of the box.
    notifications: {
      enabled: false,
      channels: ['chat'],
      cooldownMinutes: 5,
    },
    // Runner-pressure alerts (stacksjs/stacks#1850). Fires when an
    // org's queue depth stays at or above `queuedThreshold` for a
    // full `windowMinutes` of dashboard refreshes. Hysteresis means a
    // sustained-pressure alert clears only after queue drops below
    // threshold for another full window before re-firing.
    alerts: {
      enabled: false,
      queuedThreshold: 8,
      windowMinutes: 10,
      channels: ['chat'],
      retentionHours: 24,
    },
  },
} satisfies DashboardConfig
