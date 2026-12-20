import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `.env.example` is the list of what this app can be configured with. It
 * drifted: renamed variables stayed under their old names, another project's
 * secret sat in it, and most of what the app added later was never listed.
 * These tests hold the two in step, from the source on disk.
 */

const root = join(import.meta.dir, '../..')
const SOURCE_DIRS = ['app', 'config', 'routes', 'resources', 'scripts']

/**
 * Read in code, deliberately not in `.env.example`. Each entry says why.
 * A name that stops being read, or that gets documented, fails the test, so
 * the list cannot go stale.
 */
const NOT_DOCUMENTED: Record<string, string> = {
  // Set by the runtime or the tooling, never by an operator.
  NODE_ENV: 'set by Bun and the build',
  SCREENSHOT_BASE_URL: 'docs capture tooling, set by .github/workflows/docs-media.yml',
  STORY_BASE_URL: 'docs capture tooling, set by .github/workflows/docs-media.yml',
  ANDROID_OUTPUT: 'native build output path, set by the release scripts',
  IOS_OUTPUT: 'native build output path, set by the release scripts',
  ANDROID_VERSION_CODE: 'Play version code, set by .github/workflows/android-release.yml',
  BUDDY_TEST_BATCH_FILES: 'test batch size, shared with buddy test by scripts/test-coverage.ts',
  COVERAGE_BASELINE_OUT: 'where CI has scripts/test-coverage.ts write the baseline it measured',
  GITHUB_ACTIONS: 'set by GitHub Actions on its runners',

  // config/env.ts schema entries the scaffold declares with working defaults.
  API_PREFIX: 'framework default (/api)',
  DOCS_PREFIX: 'framework default',
  AWS_DEFAULT_PASSWORD: 'scaffold schema entry, unused by Tipami',
  PORT_ADMIN: 'framework port map default',
  PORT_API: 'framework port map default',
  PORT_BACKEND: 'framework port map default',
  PORT_DESKTOP: 'framework port map default',
  PORT_DOCS: 'framework port map default',
  PORT_EMAIL: 'framework port map default',
  PORT_INSPECT: 'framework port map default',
  PORT_LIBRARY: 'framework port map default',
  PORT_SYSTEM_TRAY: 'framework port map default',
  DB_POOL_ACQUIRE_TIMEOUT_MS: 'framework pool default, SQLite has no pool',
  DB_POOL_IDLE_TIMEOUT_MS: 'framework pool default, SQLite has no pool',
  DB_POOL_MAX: 'framework pool default, SQLite has no pool',
  DB_READ_AUTO_ROUTE: 'read replicas, not used with SQLite',
  DB_READ_HOSTS: 'read replicas, not used with SQLite',

  // Scaffold config tuning that keeps its framework default.
  DB_MIGRATE_CONFIRM: 'framework migration prompt default',
  DB_MIGRATE_FRESH: 'framework migration default',
  DB_QUERY_LOGGING_ANALYSIS_ENABLED: 'query log tuning default',
  DB_QUERY_LOGGING_ANALYZE_ALL: 'query log tuning default',
  DB_QUERY_LOGGING_EXPLAIN_PLAN: 'query log tuning default',
  DB_QUERY_LOGGING_PRUNE_FREQUENCY: 'query log tuning default',
  DB_QUERY_LOGGING_RETENTION_DAYS: 'query log tuning default',
  DB_QUERY_LOGGING_SLOW_THRESHOLD: 'query log tuning default',
  DB_QUERY_LOGGING_SUGGESTIONS: 'query log tuning default',
  AUTH_PASSWORD_FIELD: 'framework auth default',
  AUTH_PASSWORD_RESET_EXPIRE: 'framework auth default',
  AUTH_PASSWORD_RESET_THROTTLE: 'framework auth default',
  AUTH_REFRESH_TOKEN_EXPIRY: 'framework auth default',
  AUTH_TOKEN_EXPIRY: 'framework auth default',
  AUTH_TOKEN_ROTATION: 'framework auth default',
  AUTH_USERNAME_FIELD: 'framework auth default',
  REALTIME_MODE: 'framework realtime default (in-process)',
  BROADCAST_APP_ID: 'realtime server option, Tipami streams in-process',
  BROADCAST_APP_KEY: 'realtime server option, Tipami streams in-process',
  BROADCAST_APP_SECRET: 'realtime server option, Tipami streams in-process',
  BROADCAST_CORS_ORIGIN: 'realtime server option, Tipami streams in-process',
  BROADCAST_DEBUG: 'realtime server option, Tipami streams in-process',
  BROADCAST_DRIVER: 'realtime server option, Tipami streams in-process',
  BROADCAST_HOST: 'realtime server option, Tipami streams in-process',
  BROADCAST_METRICS_ENABLED: 'realtime server option, Tipami streams in-process',
  BROADCAST_PORT: 'realtime server option, Tipami streams in-process',
  BROADCAST_RATE_LIMIT_ENABLED: 'realtime server option, Tipami streams in-process',
  BROADCAST_REDIS_ENABLED: 'realtime server option, Tipami streams in-process',
  BROADCAST_REDIS_PREFIX: 'realtime server option, Tipami streams in-process',
  BROADCAST_SCHEME: 'realtime server option, Tipami streams in-process',
  PUSHER_APP_CLUSTER: 'Pusher realtime driver, not used',
  PUSHER_APP_ID: 'Pusher realtime driver, not used',
  PUSHER_APP_KEY: 'Pusher realtime driver, not used',
  PUSHER_APP_SECRET: 'Pusher realtime driver, not used',
  PUSHER_APP_USE_TLS: 'Pusher realtime driver, not used',

  // config/services.ts and config/sms.ts list every provider the framework
  // can talk to. Tipami uses none of these.
  ANTHROPIC_API_KEY: 'AI provider, not used',
  ANTHROPIC_MAX_TOKENS: 'AI provider, not used',
  ANTHROPIC_MODEL: 'AI provider, not used',
  OLLAMA_EMBEDDING_MODEL: 'AI provider, not used',
  OLLAMA_HOST: 'AI provider, not used',
  OLLAMA_MODEL: 'AI provider, not used',
  OPENAI_API_KEY: 'AI provider, not used',
  OPENAI_BASE_URL: 'AI provider, not used',
  OPENAI_EMBEDDING_MODEL: 'AI provider, not used',
  OPENAI_MODEL: 'AI provider, not used',
  DISCORD_BOT_TOKEN: 'chat provider, not used',
  DISCORD_MAX_RETRIES: 'chat provider, not used',
  DISCORD_RETRY_TIMEOUT: 'chat provider, not used',
  DISCORD_WEBHOOK_URL: 'chat provider, not used',
  SLACK_APP_ID: 'chat provider, not used',
  SLACK_BOT_TOKEN: 'chat provider, not used',
  SLACK_CLIENT_ID: 'chat provider, not used',
  SLACK_MAX_RETRIES: 'chat provider, not used',
  SLACK_RETRY_TIMEOUT: 'chat provider, not used',
  SLACK_SECRET_KEY: 'chat provider, not used',
  SLACK_WEBHOOK_URL: 'chat provider, not used',
  TEAMS_MAX_RETRIES: 'chat provider, not used',
  TEAMS_RETRY_TIMEOUT: 'chat provider, not used',
  TEAMS_WEBHOOK_URL: 'chat provider, not used',
  MAILGUN_API_KEY: 'mail provider, not used',
  MAILGUN_DOMAIN: 'mail provider, not used',
  MAILGUN_ENDPOINT: 'mail provider, not used',
  MAILGUN_MAX_RETRIES: 'mail provider, not used',
  MAILGUN_RETRY_TIMEOUT: 'mail provider, not used',
  MAILTRAP_HOST: 'mail provider, not used',
  MAILTRAP_INBOX_ID: 'mail provider, not used',
  MAILTRAP_MAX_RETRIES: 'mail provider, not used',
  MAILTRAP_RETRY_TIMEOUT: 'mail provider, not used',
  MAILTRAP_TOKEN: 'mail provider, not used',
  SENDGRID_API_KEY: 'mail provider, not used',
  SENDGRID_MAX_RETRIES: 'mail provider, not used',
  SENDGRID_RETRY_TIMEOUT: 'mail provider, not used',
  MAIL_MAX_RETRIES: 'mail retry default',
  MAIL_RETRY_TIMEOUT: 'mail retry default',
  FACEBOOK_CLIENT_ID: 'social sign-in provider, not offered',
  FACEBOOK_CLIENT_SECRET: 'social sign-in provider, not offered',
  FACEBOOK_REDIRECT_URL: 'social sign-in provider, not offered',
  GITHUB_CLIENT_ID: 'social sign-in provider, not offered',
  GITHUB_CLIENT_SECRET: 'social sign-in provider, not offered',
  GITHUB_REDIRECT_URL: 'social sign-in provider, not offered',
  TWITTER_CLIENT_ID: 'social sign-in provider, not offered',
  TWITTER_CLIENT_SECRET: 'social sign-in provider, not offered',
  TWITTER_REDIRECT_URL: 'social sign-in provider, not offered',
  REPORTSHQ_LICENSE: 'HQ service, not connected',
  REPORTSHQ_URL: 'HQ service, not connected',
  STATUSHQ_KEY: 'HQ service, not connected',
  STATUSHQ_READ_KEY: 'HQ service, not connected',
  STATUSHQ_URL: 'HQ service, not connected',
  SUPPORTHQ_ENABLED: 'HQ service, not connected',
  SUPPORTHQ_KEY: 'HQ service, not connected',
  SUPPORTHQ_MESSENGER: 'HQ service, not connected',
  SUPPORTHQ_PROJECT_ID: 'HQ service, not connected',
  SUPPORTHQ_READ_KEY: 'HQ service, not connected',
  SUPPORTHQ_URL: 'HQ service, not connected',
  VONAGE_API_KEY: 'SMS provider, not used',
  VONAGE_API_SECRET: 'SMS provider, not used',
  VONAGE_FROM_NUMBER: 'SMS provider, not used',
  SMS_SENDER_ID: 'AWS SMS sender, not used',
  SMS_ORIGINATION_NUMBER: 'AWS SMS sender, not used',
}

/**
 * Documented in `.env.example` and read only by framework packages, so no
 * file in this repository names them.
 */
const READ_BY_FRAMEWORK: Record<string, string> = {
  APP_STORE_CONNECT_ISSUER_ID: 'buddy release:ios and release:testers',
  APP_STORE_CONNECT_KEY_ID: 'buddy release:ios and release:testers',
  AWS_ENDPOINT: '@stacksjs/storage S3 disk',
  AWS_PROFILE: 'buddy deploy and DNS credentials',
  AWS_URL: '@stacksjs/storage S3 disk',
  AWS_USE_PATH_STYLE_ENDPOINT: '@stacksjs/storage S3 disk',
  DOTENV_PRIVATE_KEY: 'the env plugin preloaded from bunfig.toml',
  DOTENV_PUBLIC_KEY: 'buddy env:set and env:encrypt',
  FILESYSTEM_DISK: '@stacksjs/storage default disk',
  FRONTEND_STRIPE_PUBLIC_KEY: '@stacksjs/browser Stripe helpers',
  STACKS_MAIL_API_KEY: 'the stacks-mail driver',
  STACKS_MAIL_API_URL: 'the stacks-mail driver',
  STACKS_MAIL_TENANT: 'the stacks-mail driver',
  SUDO_PASSWORD: 'buddy dev and setup:ssl',
  TS_CLOUD_UI_DISABLE: 'the ts-cloud management dashboard',
  TS_CLOUD_UI_DOMAIN: 'the ts-cloud management dashboard',
  TS_CLOUD_UI_PASSWORD: 'the ts-cloud management dashboard',
  TS_CLOUD_UI_USERNAME: 'the ts-cloud management dashboard',
}

function sourceFiles(): string[] {
  const glob = new Bun.Glob('**/*.{ts,mts,js,mjs,stx,sh}')
  return SOURCE_DIRS.flatMap(dir => [...glob.scanSync({ cwd: join(root, dir), onlyFiles: true })]
    .filter(path => !path.includes('node_modules/'))
    .map(path => join(dir, path)))
}

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
}

/** Every variable the code reads by name. */
function namesReadInCode(): Set<string> {
  const names = new Set<string>()
  const access = /\b(?:process\.env|Bun\.env|import\.meta\.env|env)(?:\.([A-Z][A-Z0-9_]+)|\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\])/g
  const helper = /\b\w*[Ee]nv\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g
  for (const path of sourceFiles()) {
    if (path.endsWith('.sh'))
      continue
    const source = withoutComments(readFileSync(join(root, path), 'utf8'))
    for (const match of source.matchAll(access))
      names.add((match[1] ?? match[2])!)
    for (const match of source.matchAll(helper))
      names.add(match[1]!)
  }
  // config/env.ts declares the typed schema: its keys are variables too.
  const schema = withoutComments(readFileSync(join(root, 'config/env.ts'), 'utf8'))
  for (const match of schema.matchAll(/^ {2}([A-Z][A-Z0-9_]+):\s*\{/gm))
    names.add(match[1]!)
  return names
}

/** Every word in the source, to find names that are looked up indirectly. */
function wordsInSource(): Set<string> {
  const words = new Set<string>()
  const files = [...sourceFiles(), ...[...new Bun.Glob('.github/**/*.{yml,ts}').scanSync({ cwd: root, dot: true })]]
  for (const path of files) {
    for (const match of readFileSync(join(root, path), 'utf8').matchAll(/\b[A-Z][A-Z0-9_]{2,}\b/g))
      words.add(match[0])
  }
  return words
}

const exampleLines = readFileSync(join(root, '.env.example'), 'utf8').split('\n')
const definitions = exampleLines.flatMap(line => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1] ?? [])
/** Set lines and commented-out `# NAME=` lines both document a variable. */
const documented = new Set(exampleLines.flatMap(line => /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line)?.[1] ?? []))
const readInCode = namesReadInCode()
const words = wordsInSource()

describe('.env.example', () => {
  test('documents every variable the code reads', () => {
    const missing = [...readInCode].filter(name => !documented.has(name) && !(name in NOT_DOCUMENTED)).sort()
    expect(missing).toEqual([])
  })

  test('documents nothing the app and its framework do not read', () => {
    const unread = [...documented].filter(name => !words.has(name) && !(name in READ_BY_FRAMEWORK)).sort()
    expect(unread).toEqual([])
  })

  test('sets each variable once', () => {
    const repeated = definitions.filter((name, index) => definitions.indexOf(name) !== index)
    expect(repeated).toEqual([])
  })

  test('keeps both exception lists current', () => {
    expect(Object.keys(NOT_DOCUMENTED).filter(name => !readInCode.has(name) || documented.has(name))).toEqual([])
    expect(Object.keys(READ_BY_FRAMEWORK).filter(name => !documented.has(name) || words.has(name))).toEqual([])
  })
})
