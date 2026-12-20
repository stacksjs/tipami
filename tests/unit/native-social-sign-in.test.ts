import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createSessionHandoff, redeemSessionHandoff } from '@stacksjs/auth'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { status } from '@stacksjs/stx/native/testing'
import { createNativeHandoffPkce, NATIVE_SOCIAL_RETURN, nativeHandoffCode, nativeSocialSignIn, readNativeSessionAnswer, verifyNativeTwoFactor } from '../../resources/functions/native-social-sign-in'
import { refreshDatabase } from '../support/database'
import { mountNativeScreen } from '../support/native-screen'

/**
 * Native social sign-in follows the framework's handoff: the callback lands on
 * `tipami://auth-callback#stx_handoff=<code>`, and the app redeems the code
 * with the verifier behind the challenge it started with, because the sign-in
 * sheet's cookies are not the app's.
 */
const database = refreshDatabase({ auth: true })

const host = { crypto: { randomUUID: async () => crypto.randomUUID() } }

function fakeApi(answer: (path: string, body: any) => { ok: boolean, status: number, body: any }) {
  const sent: Array<{ path: string, method?: string, body: any }> = []
  return {
    sent,
    api: {
      origin: 'https://tipami.example.invalid',
      async send(path: string, method?: string, body?: unknown) {
        sent.push({ path, method, body })
        return answer(path, body)
      },
    },
  }
}

describe('native social sign-in', () => {
  test('the challenge is the SHA-256 of a verifier only the app holds, and the framework redeems with it', async () => {
    const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Native', email: 'native-social@example.invalid', password: 'unused' }])
    const { verifier, challenge } = await createNativeHandoffPkce(host)
    expect(verifier).toMatch(/^[a-f0-9]{64}$/)
    expect(challenge).toMatch(/^[a-f0-9]{64}$/)
    expect(challenge).not.toBe(verifier)

    const handoff = await createSessionHandoff(Number(userId), { bindTo: { challenge } })
    expect(handoff.cookie).toBeNull()
    const other = await createNativeHandoffPkce(host)
    expect(await redeemSessionHandoff(handoff.code, other.verifier)).toBeNull()

    const second = await createSessionHandoff(Number(userId), { bindTo: { challenge } })
    expect(await redeemSessionHandoff(second.code, verifier)).toMatchObject({ userId: Number(userId) })
    expect(await redeemSessionHandoff(second.code, verifier)).toBeNull()
  })

  test('reads the code from the fragment the framework redirects with', () => {
    const code = 'a'.repeat(64)
    expect(nativeHandoffCode(`${NATIVE_SOCIAL_RETURN}#stx_handoff=${code}`)).toBe(code)
    expect(nativeHandoffCode(`${NATIVE_SOCIAL_RETURN}#state=1&stx_handoff=${code}`)).toBe(code)
    expect(nativeHandoffCode(`${NATIVE_SOCIAL_RETURN}?social_code=${code}`)).toBeNull()
    expect(nativeHandoffCode(`${NATIVE_SOCIAL_RETURN}#stx_handoff=not-a-code`)).toBeNull()
  })

  test('starts the flow with the challenge and redeems the code with the verifier', async () => {
    const code = 'b'.repeat(64)
    let opened = ''
    const browser = {
      async open(url: string, options?: { mode?: string, callbackScheme?: string }) {
        opened = url
        expect(options).toEqual({ mode: 'auth', callbackScheme: 'tipami' })
        return { cancelled: false, url: `${NATIVE_SOCIAL_RETURN}#stx_handoff=${code}` }
      },
    }
    const { api, sent } = fakeApi(() => ({ ok: true, status: 200, body: { access_token: 'native-token', token: 'native-token', user: { id: 7 } } }))

    const result = await nativeSocialSignIn({ ...host, browser }, api, 'google')

    expect(result).toEqual({ kind: 'signed-in', token: 'native-token', user: { id: 7 } })
    const url = new URL(opened)
    expect(url.pathname).toBe('/auth/google')
    expect(url.searchParams.get('redirect_to')).toBe(NATIVE_SOCIAL_RETURN)
    const challenge = url.searchParams.get('handoff_challenge')!
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ path: '/auth/handoff', method: 'POST', body: { code } })
    const verifier = sent[0]!.body.verifier
    const digest = new Bun.CryptoHasher('sha256').update(verifier).digest('hex')
    expect(digest).toBe(challenge)
  })

  test('an account with a second factor stops at the challenge instead of signing in', async () => {
    const browser = { open: async () => ({ cancelled: false, url: `${NATIVE_SOCIAL_RETURN}#stx_handoff=${'c'.repeat(64)}` }) }
    const { api } = fakeApi(() => ({ ok: true, status: 200, body: { requires_two_factor: true, challenge_token: 'challenge-1' } }))
    expect(await nativeSocialSignIn({ ...host, browser }, api, 'apple')).toEqual({ kind: 'two-factor', challengeToken: 'challenge-1' })
  })

  test('a closed sheet is a cancellation, and a refused or missing code is a failure', async () => {
    const { api, sent } = fakeApi(() => ({ ok: false, status: 401, body: { error: 'expired' } }))
    expect(await nativeSocialSignIn({ ...host, browser: { open: async () => ({ cancelled: true }) } }, api, 'google')).toEqual({ kind: 'cancelled' })
    await expect(nativeSocialSignIn({ ...host, browser: { open: async () => ({ cancelled: false, url: NATIVE_SOCIAL_RETURN }) } }, api, 'google'))
      .rejects.toMatchObject({ code: 'SOCIAL_SIGN_IN_FAILED' })
    expect(sent).toHaveLength(0)
    await expect(nativeSocialSignIn({ ...host, browser: { open: async () => ({ cancelled: false, url: `${NATIVE_SOCIAL_RETURN}#stx_handoff=${'d'.repeat(64)}` }) } }, api, 'google'))
      .rejects.toMatchObject({ code: 'SOCIAL_SIGN_IN_FAILED' })
  })

  test('the 2FA step signs in, asks again for a malformed code, and starts over after a spent challenge', async () => {
    const replies = [
      { ok: false, status: 422, body: { errors: {} } },
      { ok: false, status: 401, body: { error: 'Invalid or expired login attempt.' } },
      { ok: true, status: 200, body: { access_token: 'verified', user: { id: 1 } } },
    ]
    const { api, sent } = fakeApi(() => replies.shift()!)
    expect(await verifyNativeTwoFactor(api, 'challenge', '12')).toEqual({ kind: 'rejected' })
    expect(await verifyNativeTwoFactor(api, 'challenge', '000 000')).toEqual({ kind: 'expired' })
    expect(await verifyNativeTwoFactor(api, 'challenge', '123 456')).toEqual({ kind: 'signed-in', token: 'verified', user: { id: 1 } })
    expect(sent.at(-1)).toEqual({ path: '/verify-two-factor-login', method: 'POST', body: { challenge_token: 'challenge', code: '123456' } })
  })

  test('reads the token pack and the challenge in every shape the sign-in answers use', () => {
    expect(readNativeSessionAnswer({ access_token: 'a' })).toEqual({ kind: 'signed-in', token: 'a', user: null })
    expect(readNativeSessionAnswer({ data: { token: 'b', user: { id: 2 } } })).toEqual({ kind: 'signed-in', token: 'b', user: { id: 2 } })
    expect(readNativeSessionAnswer({ requires_two_factor: true, challenge_token: 'c' })).toEqual({ kind: 'two-factor', challengeToken: 'c' })
    expect(readNativeSessionAnswer({ requires_two_factor: true })).toBeNull()
    expect(readNativeSessionAnswer(null)).toBeNull()
  })

  test('the Account screen signs in with a provider and finishes at the 2FA step', async () => {
    const origin = 'https://tipami.example.invalid'
    const sessionKey = `tipami.session:${origin}`
    const compiled = await compileNativeBundle({
      screens: { Account: join(process.cwd(), 'resources/native/Account.stx') },
      initialScreen: 'Account',
      root: process.cwd(),
      minify: true,
    })
    const code = 'e'.repeat(64)
    const posted: Array<{ path: string, body: any, headers: Headers }> = []
    let signedIn = false
    const screen = mountNativeScreen(compiled.code, 'Account', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { 'tipami.visitor': 'nativesocialfixture1' },
      capabilities: ['browser', 'crypto'],
      native(module, method, args) {
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
        if (module === 'Browser' && method === 'open') {
          expect(String(args[0])).toContain('handoff_challenge=')
          return { cancelled: false, url: `${NATIVE_SOCIAL_RETURN}#stx_handoff=${code}` }
        }
      },
      api(path, init) {
        if (init.method === 'POST')
          posted.push({ path, headers: new Headers(init.headers), body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
        if (path === '/api/account')
          return { data: { providers: [{ name: 'google', configured: true }] } }
        if (path === '/api/me')
          return signedIn ? { data: { user: { name: 'Social Buyer', email: 'social@example.invalid' } } } : status(401)
        if (path === '/auth/handoff')
          return { requires_two_factor: true, challenge_token: 'native-challenge' }
        if (path === '/verify-two-factor-login') {
          signedIn = true
          return { access_token: 'native-2fa-token', user: { id: 9 } }
        }
        return { data: {} }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-social-google')), 'the provider button shows')
      await screen.settle(200)
      screen.press(screen.byTestID('native-social-google')!)
      await screen.waitFor(() => screen.byTestID('native-account-two-factor')?.style.display !== 'none', 'the 2FA step shows')
      expect(screen.byTestID('native-account-sign-in')?.style.display).toBe('none')
      const handoff = posted.find(entry => entry.path === '/auth/handoff')!
      expect(handoff.body).toMatchObject({ code })
      expect(handoff.body.verifier).toMatch(/^[a-f0-9]{64}$/)

      screen.type(screen.byTestID('native-account-two-factor-code')!, '123456')
      screen.press(screen.byTestID('native-account-two-factor-verify')!)
      await screen.waitFor(() => screen.texts().includes('Social Buyer'), 'the account loads after the code')
      expect(posted.find(entry => entry.path === '/verify-two-factor-login')?.body).toEqual({ challenge_token: 'native-challenge', code: '123456' })
      for (const path of ['/auth/handoff', '/verify-two-factor-login']) {
        const { headers } = posted.find(entry => entry.path === path)!
        const token = headers.get('X-CSRF-Token')
        expect(token).toMatch(/^[a-f0-9]{32}$/)
        expect(headers.get('Cookie')).toBe(`X-CSRF-Token=${token}`)
        expect(headers.has('Authorization')).toBeFalse()
      }
      expect(screen.secureStorage[sessionKey]).toBe('native-2fa-token')
    }
    finally {
      screen.unmount()
    }
  }, 45_000)
})

