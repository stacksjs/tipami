import { beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { RateLimiter } from '@stacksjs/auth'
import { db } from '@stacksjs/database'
import { CaptureEmailDriver } from '@stacksjs/email'
import { bootAppListeners } from '@stacksjs/events'
import { makeHash, verifyHash } from '@stacksjs/security'
import SendPasswordResetEmailAction from '../../app/Actions/Password/SendPasswordResetEmailAction'
import SendPasswordResetEmailJob from '../../app/Jobs/SendPasswordResetEmailJob'
import { tsCloud } from '../../config/cloud'
import { routeHarness } from '../support/route-harness'

/** Forgotten passwords: the request, the mail and the link in it, on the real routes. */

const { post } = routeHarness()
const EMAIL = 'ada@mail-reader.com'
/** The reset mails sent since the test began. */
const sent = () => CaptureEmailDriver.all().filter(message => message.text?.includes('/reset-password#')) as unknown as Array<{ to: string, subject: string, text: string, html: string }>

beforeAll(async () => {
  await import('@stacksjs/defaults/routes/auth.ts')
})
beforeEach(async () => {
  CaptureEmailDriver.clear()
  await RateLimiter.resetAttempts(`password_reset:${EMAIL}`)
  await RateLimiter.resetAttempts(`password_reset_attempt:${EMAIL}`)
})

async function account(email = EMAIL): Promise<number> {
  const row = await db.insertInto('users').values({ name: 'Ada', email, password: await makeHash('the old password', { algorithm: 'bcrypt' }) }).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}
const send = (payload: { email: string, locale?: string }) => (SendPasswordResetEmailJob as any).handle(payload)
/** The link of the last mail, and what its fragment carries. */
function link() {
  const url = new URL(sent().at(-1)!.text.match(/https?:\/\/\S+/)![0])
  return { url, credential: Object.fromEntries(new URLSearchParams(url.hash.slice(1))) as { token: string, email: string } }
}

describe('asking for a link', () => {
  test('answers the same for an address with an account and one without', async () => {
    await account()
    const known = await post('/password/forgot', { email: EMAIL, locale: 'de' })
    const unknown = await post('/password/forgot', { email: 'nobody@mail-reader.com', locale: 'de' })
    expect(known.status).toBe(200)
    expect(unknown).toEqual(known)
    // Through the queue, and only to the account.
    expect(sent().map(message => [message.to, message.subject])).toEqual([[EMAIL, 'Neues Passwort für Tipami wählen']])
  })

  test('refuses what is not an address, and the same mailbox over and over', async () => {
    expect((await post('/password/forgot', { email: 'ada' })).status).toBe(422)
    const statuses: number[] = []
    for (let i = 0; i < 12; i++) {
      const answer: any = await (SendPasswordResetEmailAction as any).handle({ get: (key: string) => ({ email: EMAIL } as any)[key] })
      statuses.push(answer.status)
    }
    expect(statuses[0]).toBe(200)
    expect(statuses.at(-1)).toBe(429)
  })
})

describe('the mail', () => {
  test('is in the language of the page, and leads to that page with the credential in the fragment', async () => {
    await account()
    await send({ email: EMAIL, locale: 'de' })
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatchObject({ to: EMAIL, subject: 'Neues Passwort für Tipami wählen' })
    expect(sent()[0]!.text).toContain('60 Minuten')
    const { url, credential } = link()
    expect(url.pathname).toBe('/de/reset-password')
    expect(url.search).toBe('')
    expect(credential.email).toBe(EMAIL)
    expect(sent()[0]!.html).toContain('/de/reset-password#token=')
  })

  test('is not sent for an unknown address or one nobody reads', async () => {
    await account('ops@tipami.test')
    await send({ email: 'nobody@mail-reader.com' })
    await send({ email: 'ops@tipami.test' })
    expect(CaptureEmailDriver.count()).toBe(0)
    expect(await db.selectFrom('password_resets').selectAll().execute()).toEqual([])
  })

  test('is tried again only after a new token can be made', async () => {
    const { config } = await import('@stacksjs/config')
    const { backoff } = SendPasswordResetEmailJob as unknown as { backoff: number[] }
    expect(Math.min(...backoff)).toBeGreaterThan(Number(config.auth.passwordReset?.throttle))
  })

  test('goes to a queue production works, like every queue an app job names', async () => {
    const worked = (tsCloud.sites as any).main.queues.map((each: { queue: string }) => each.queue)
    expect(worked).toContain('emails')
    const directory = join(import.meta.dir, '../../app/Jobs')
    for (const file of readdirSync(directory)) {
      const queue = (await Bun.file(join(directory, file)).text()).match(/^ {2}queue: '([^']+)'/m)?.[1]
      // `default` holds what the scheduler runs itself.
      if (queue && queue !== 'default')
        expect(worked, file).toContain(queue)
    }
  })
})

describe('the link', () => {
  test('sets the new password once', async () => {
    const id = await account()
    await send({ email: EMAIL })
    const { url, credential } = link()
    expect(url.pathname).toBe('/reset-password')
    expect((await post('/password/verify-token', credential)).status).toBe(200)

    const reset = { ...credential, password: 'a brand new one', password_confirmation: 'a brand new one' }
    expect((await post('/password/reset', reset)).status).toBe(200)
    const user = await db.selectFrom('users').where('id', '=', id).select('password').executeTakeFirstOrThrow()
    expect(await verifyHash('a brand new one', String(user.password))).toBe(true)

    // Used up: neither the check nor a second try takes it.
    expect((await post('/password/verify-token', credential)).status).toBe(400)
    expect((await post('/password/reset', reset)).status).toBe(400)
  })

  test('stops the alerts of every phone the account was on, and of nobody else', async () => {
    const id = await account()
    const other = await account('bob@mail-reader.com')
    for (const [uuid, user_id] of [['lost-phone', id], ['bobs-phone', other]] as const)
      await db.insertInto('push_devices').values({ uuid, user_id, platform: 'ios', token: `token-of-${uuid}`, active: 1 }).execute()
    await bootAppListeners()
    await send({ email: EMAIL })
    expect((await post('/password/reset', { ...link().credential, password: 'a brand new one', password_confirmation: 'a brand new one' })).status).toBe(200)
    const phones = () => db.selectFrom('push_devices').select(['uuid', 'token', 'active']).orderBy('id').execute()
    // The listener runs beside the answer.
    for (let i = 0; i < 100 && (await phones())[0]!.active; i++)
      await Bun.sleep(10)
    expect(await phones()).toEqual([
      { uuid: 'lost-phone', token: 'revoked:lost-phone', active: 0 },
      { uuid: 'bobs-phone', token: 'token-of-bobs-phone', active: 1 },
    ])
  })

  test('stops working when its time is over', async () => {
    await account()
    await send({ email: EMAIL })
    await db.updateTable('password_resets').set({ expires_at: '2020-01-01 00:00:00' }).where('email', '=', EMAIL).execute()
    expect((await post('/password/verify-token', link().credential)).status).toBe(400)
  })

  test('is not spent by a password that is too short', async () => {
    await account()
    await send({ email: EMAIL })
    const { credential } = link()
    expect((await post('/password/reset', { ...credential, password: 'short', password_confirmation: 'short' })).status).toBe(422)
    expect((await post('/password/verify-token', credential)).status).toBe(200)
  })

  test('rate limits bursts to the same mailbox atomically with 429', async () => {
    const burstEmail = `burst-${crypto.randomUUID().slice(0, 8)}@mail-reader.com`
    await account(burstEmail)
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      (SendPasswordResetEmailAction as any).handle({ get: (key: string) => ({ email: burstEmail } as any)[key] })))
    const statuses = results.map((r: { status: number }) => r.status)
    expect(statuses.filter(code => code === 200).length).toBeLessThanOrEqual(5)
    expect(statuses).toContain(429)
  })
})
