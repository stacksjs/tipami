import { appendFileSync } from 'node:fs'
import process from 'node:process'
import { envLine } from './env-line'

/**
 * How the server sends mail, for the production `.env`.
 *
 * The `stacks-mail` driver reads `STACKS_MAIL_API_URL` and
 * `STACKS_MAIL_API_KEY`. Without an address it falls back to SMTP, which
 * needs its own username and password. A setting that cannot send is said
 * here, where somebody is watching, and on the operations dashboard.
 */
export function mailEnv(env: Record<string, string | undefined>): { lines: string[], warning: string | null } {
  const mailer = env.MAIL_MAILER
    || (env.STACKS_MAIL_API_KEY ? 'stacks-mail' : env.COMMSHQ_KEY ? 'commshq' : env.MAIL_USERNAME ? 'smtp' : 'stacks-mail')
  const values: Record<string, string | undefined> = {
    MAIL_MAILER: mailer,
    MAIL_HOST: env.MAIL_HOST || 'mail.stacksjs.com',
    MAIL_PORT: env.MAIL_PORT || '587',
    MAIL_USERNAME: env.MAIL_USERNAME,
    MAIL_PASSWORD: env.MAIL_PASSWORD,
    MAIL_FROM_NAME: env.MAIL_FROM_NAME || 'Tipami',
    MAIL_FROM_ADDRESS: env.MAIL_FROM_ADDRESS || 'hello@tipami.org',
  }
  if (env.STACKS_MAIL_API_KEY) {
    const url = env.STACKS_MAIL_API_URL || 'https://mail.stacksjs.com'
    if (!/^https:\/\/[^\s/]+$/.test(url))
      throw new Error('STACKS_MAIL_API_URL must be an https origin without a path.')
    Object.assign(values, {
      STACKS_MAIL_API_URL: url,
      STACKS_MAIL_API_KEY: env.STACKS_MAIL_API_KEY,
      STACKS_MAIL_TENANT: env.STACKS_MAIL_TENANT || 'tipami',
    })
  }
  if (Boolean(env.MAIL_USERNAME) !== Boolean(env.MAIL_PASSWORD))
    throw new Error('Set MAIL_USERNAME and MAIL_PASSWORD together.')

  const sends = (mailer === 'commshq' && Boolean(env.COMMSHQ_KEY))
    || (mailer === 'stacks-mail' && Boolean(env.STACKS_MAIL_API_KEY))
    || Boolean(env.MAIL_USERNAME && env.MAIL_PASSWORD)
  return {
    lines: Object.entries(values).flatMap(([name, value]) => value ? [envLine(name, value)] : []),
    warning: sends ? null : 'No mail can be sent: set COMMSHQ_KEY, STACKS_MAIL_API_KEY, or MAIL_USERNAME and MAIL_PASSWORD.',
  }
}

if (import.meta.main) {
  try {
    const { lines, warning } = mailEnv(process.env)
    appendFileSync('.env', `${lines.join('\n')}\n`)
    if (warning)
      console.warn(`::warning title=Mail is not set up::${warning}`)
  }
  catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'The mail settings are not valid.'}`)
    process.exit(1)
  }
}
