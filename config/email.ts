import type { EmailConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

export default {
  from: {
    name: env.MAIL_FROM_NAME || 'Tipami',
    address: env.MAIL_FROM_ADDRESS || 'hello@example.com',
  },

  domain: env.MAIL_DOMAIN || env.APP_DOMAIN || 'example.com',
  mailboxes: [],
  forwards: {},
  url: env.APP_URL || 'tipami.localhost',
  charset: 'UTF-8',

  // Every public signup confirms its address first: a list created by the
  // first signup (the framework's default list) starts with double opt-in on.
  newsletter: {
    doubleOptIn: true,
  },

  server: {
    // Explicit opt-in: a generated application must never reconcile the
    // framework repository's shared mail server or mailboxes.
    enabled: false,
    scan: true,
    subdomain: 'mail',
  },
} satisfies EmailConfig
