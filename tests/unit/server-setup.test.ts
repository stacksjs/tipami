import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { appLinkEnv } from '../../.github/scripts/write-app-link-env'
import { mailEnv } from '../../.github/scripts/write-mail-env'
import { mailConfigured, missingServerSetup } from '../../app/Actions/Admin/server-setup'
import { routeHarness } from '../support/route-harness'

/** Settings whose absence stops a feature without failing anything. */

const { get, signIn } = routeHarness()

const names = ['MAIL_MAILER', 'MAIL_USERNAME', 'MAIL_PASSWORD', 'STACKS_MAIL_API_URL', 'STACKS_MAIL_API_KEY', 'ANDROID_APP_LINK_CERT_SHA256']
let before: Record<string, string | undefined>
beforeEach(() => {
  before = Object.fromEntries(names.map(name => [name, process.env[name]]))
  for (const name of names)
    delete process.env[name]
})
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined)
      delete process.env[name]
    else
      process.env[name] = value
  }
})

describe('the mail settings a deploy writes', () => {
  test('are the ones the stacks-mail driver reads, and count as set up', () => {
    const { lines, warning } = mailEnv({ STACKS_MAIL_API_KEY: 'key-for-a-test' })
    expect(warning).toBeNull()
    expect(lines).toContain('STACKS_MAIL_API_KEY=key-for-a-test')
    expect(lines).toContain('STACKS_MAIL_API_URL=https://mail.stacksjs.com')
    expect(mailConfigured(Object.fromEntries(lines.map(line => line.split('='))))).toBe(true)
  })

  test('say so when nothing can be sent', () => {
    const { lines, warning } = mailEnv({})
    expect(warning).toContain('STACKS_MAIL_API_KEY')
    // An address without a key would be refused on every send.
    expect(lines.some(line => line.startsWith('STACKS_MAIL_API_URL'))).toBe(false)
    expect(mailConfigured({ MAIL_MAILER: 'stacks-mail' })).toBe(false)
  })

  test('are refused half set or over several lines', () => {
    expect(() => mailEnv({ MAIL_USERNAME: 'someone' })).toThrow('together')
    expect(() => mailEnv({ STACKS_MAIL_API_KEY: 'a\nB=c' })).toThrow('single line')
    expect(() => mailEnv({ STACKS_MAIL_API_KEY: 'a', STACKS_MAIL_API_URL: 'http://mail.example' })).toThrow('https')
  })
})

test('a deploy passes on the Android certificate, and refuses one that is not', () => {
  const plain = 'ab'.repeat(32)
  expect(appLinkEnv({ ANDROID_APP_LINK_CERT_SHA256: plain })).toBe(`ANDROID_APP_LINK_CERT_SHA256=${Array.from({ length: 32 }).fill('AB').join(':')}\n`)
  expect(appLinkEnv({})).toBe('')
  expect(() => appLinkEnv({ ANDROID_APP_LINK_CERT_SHA256: 'nonsense' })).toThrow('SHA-256')
})

test('operations sees what the server lacks, and the public demo operator does not', async () => {
  expect(missingServerSetup()).toContain('mail')
  process.env.STACKS_MAIL_API_URL = 'https://mail.example.invalid'
  process.env.STACKS_MAIL_API_KEY = 'key-for-a-test'
  expect(missingServerSetup()).not.toContain('mail')

  const path = '/admin/server-setup'
  expect((await get(path)).status).toBe(401)
  const seen = await get(path, { authorization: `Bearer ${await signIn(['admin'])}` })
  expect(seen.status).toBe(200)
  expect(seen.body.data.missing).toEqual(missingServerSetup())
  expect((await get(path, { authorization: `Bearer ${await signIn(['demo-operator'])}` })).body.data.missing).toEqual([])
})
