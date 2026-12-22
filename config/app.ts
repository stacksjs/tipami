import type { AppConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * **Application Configuration**
 *
 * This configuration defines all of your application options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default {
  name: env.APP_NAME ?? 'Tipami',
  description: 'Find the good places near you, order from them, and watch it arrive.',
  env: env.APP_ENV ?? 'local',
  url: env.APP_URL ?? 'tipami.localhost',
  redirectUrls: [],
  debug: env.DEBUG ?? false,
  key: env.APP_KEY,

  maintenanceMode: env.APP_MAINTENANCE ?? false,
  comingSoonMode: env.APP_COMING_SOON ?? false,
  comingSoonSecret: env.APP_COMING_SOON_SECRET ?? '',
  // docMode: true, // instead of example.com/docs, deploys example.com as main entry point for docs
  docMode: false,

  timezone: 'America/Los_Angeles',
  locale: 'en',
  fallbackLocale: 'en',
  // The mailbox customers are pointed to from order tracking and the policies.
  supportEmail: env.SUPPORT_EMAIL || 'support@tipami.org',
  cipher: 'aes-256-cbc',

  // Nothing here may be indexed (see public/robots.txt), so there is nothing to
  // advertise: a generated sitemap listed the staff pages among the rest.
  seo: { sitemap: false },
} satisfies AppConfig
