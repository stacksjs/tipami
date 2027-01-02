import { beforeAll, describe, expect, test } from 'bun:test'
import { requirePasswordChange } from '@stacksjs/auth'
import { db } from '@stacksjs/database/runtime'
import { route } from '@stacksjs/router'
import { makeHash } from '@stacksjs/security'
import { getCsrf } from '../../app/Actions/Request/csrf'
import { csrfToken } from '../../resources/functions/session'
import { refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })
beforeAll(async () => {
  await import('@stacksjs/defaults/routes/auth')
  route.get('/api/csrf', getCsrf)
})

function cookieValue(setCookies: string[], name: string): string {
  const prefix = `${name}=`
  for (let i = setCookies.length - 1; i >= 0; i--) {
    const pair = setCookies[i]!.split(';')[0] ?? ''
    if (pair.startsWith(prefix))
      return pair.slice(prefix.length)
  }
  return ''
}

describe('first-login mandatory password change flow', () => {
  test('completes POST /login -> GET /me -> PUT /me/password and clears password_change_required_at', async () => {
    const email = 'firstlogin@example.com'
    const initialPassword = 'InitialPassword!2027'
    const nextPassword = 'UpdatedPassword!9876'
    const hashed = await makeHash(initialPassword)

    if (!database.connection().query('SELECT 1 FROM oauth_clients').get())
      database.seed('oauth_clients', [{ name: 'Personal Access', secret: 'secret', provider: 'users', redirect: '', personal_access_client: 1, password_client: 0, revoked: 0 }])

    await db.insertInto('users').values({
      name: 'First Login Operator',
      email,
      password: hashed,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as never).execute()

    const user = await db.selectFrom('users').select(['id']).where('email', '=', email).executeTakeFirst() as { id: number }
    expect(await requirePasswordChange(user.id)).toBe(true)

    const csrfRes = await route.handleRequest(new Request('http://localhost/api/csrf', { method: 'GET' }))
    expect(csrfRes.status).toBe(204)
    const csrf1 = cookieValue(csrfRes.headers.getSetCookie(), 'X-CSRF-Token')
    expect(csrf1).toMatch(/^[a-f0-9]{64}$/)

    // Sign in twice so there is an earlier session to revoke during password change.
    const firstLogin = await route.handleRequest(new Request('http://localhost/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Cookie': `X-CSRF-Token=${csrf1}`,
        'x-csrf-token': csrf1,
      },
      body: JSON.stringify({ email, password: initialPassword }),
    }))
    expect(firstLogin.status).toBe(200)
    const firstAuthToken = cookieValue(firstLogin.headers.getSetCookie(), 'auth-token')

    const loginRes = await route.handleRequest(new Request('http://localhost/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Cookie': `X-CSRF-Token=${csrf1}`,
        'x-csrf-token': csrf1,
      },
      body: JSON.stringify({ email, password: initialPassword }),
    }))
    expect(loginRes.status).toBe(200)
    const loginBody = await loginRes.json() as { password_change_required?: boolean, access_token?: string }
    expect(loginBody.password_change_required).toBe(true)

    const loginCookies = loginRes.headers.getSetCookie()
    const authToken = cookieValue(loginCookies, 'auth-token')
    const csrf2 = cookieValue(loginCookies, 'X-CSRF-Token') || csrf1
    expect(authToken.length).toBeGreaterThan(10)

    // GET /me works while password change is pending so the page can show the signed-in email.
    const meRes = await route.handleRequest(new Request('http://localhost/me', {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'Cookie': `auth-token=${authToken}; X-CSRF-Token=${csrf2}` },
    }))
    expect(meRes.status).toBe(200)
    const meBody = await meRes.json() as { email?: string, password_change_required_at?: string | null }
    expect(meBody.email).toBe(email)
    expect(meBody.password_change_required_at).toBeTruthy()

    // PUT /me/password changes the password, clears the mark, keeps this session, and revokes the earlier session.
    const putRes = await route.handleRequest(new Request('http://localhost/me/password', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Cookie': `auth-token=${authToken}; X-CSRF-Token=${csrf2}`,
        'x-csrf-token': csrf2,
      },
      body: JSON.stringify({
        current_password: initialPassword,
        password: nextPassword,
        password_confirmation: nextPassword,
      }),
    }))
    expect(putRes.status).toBe(200)

    // The flag is cleared and the current session remains valid.
    const afterMe = await route.handleRequest(new Request('http://localhost/me', {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'Cookie': `auth-token=${authToken}; X-CSRF-Token=${csrf2}` },
    }))
    expect(afterMe.status).toBe(200)
    const afterBody = await afterMe.json() as { password_change_required_at?: string | null }
    expect(afterBody.password_change_required_at).toBeNull()

    // The earlier session was revoked by the credential sweep.
    const revokedMe = await route.handleRequest(new Request('http://localhost/me', {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'Cookie': `auth-token=${firstAuthToken}` },
    }))
    expect(revokedMe.status).toBe(401)
  }, 15_000)

  test('GET /api/csrf rotates a stale token when X-Stacks-Csrf-Refresh: 1 is sent', async () => {
    const stale = 'a'.repeat(64)
    const preserved = await getCsrf(new Request('http://localhost/api/csrf', {
      headers: { Cookie: `X-CSRF-Token=${stale}` },
    }))
    expect(preserved.headers.get('set-cookie')).toContain(`X-CSRF-Token=${stale}`)

    const refreshed = await getCsrf(new Request('http://localhost/api/csrf', {
      headers: {
        'Cookie': `X-CSRF-Token=${stale}`,
        'X-Stacks-Csrf-Refresh': '1',
      },
    }))
    const setCookie = refreshed.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('X-CSRF-Token=')
    expect(setCookie).not.toContain(stale)
  })

  test('csrfToken() prefers the last non-empty X-CSRF-Token duplicate to match server csrfCookieToken()', () => {
    const original = (globalThis as { document?: unknown }).document
    try {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: { cookie: 'X-CSRF-Token=oldtoken; other=1; X-CSRF-Token=newtoken' },
      })
      expect(csrfToken()).toBe('newtoken')
    }
    finally {
      if (original === undefined)
        delete (globalThis as { document?: unknown }).document
      else
        Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: original })
    }
  })
})
