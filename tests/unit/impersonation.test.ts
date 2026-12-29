import { describe, expect, test } from 'bun:test'
import { createToken, migrateImpersonationTables } from '@stacksjs/auth'
import { assignRole } from '@stacksjs/auth/rbac'
import { db, migrateAuditChains, verifyAuditChain } from '@stacksjs/database'
import { getMe, postBusinessSave } from '../../app/Actions/Account/endpoints'
import { refuseDemoAccount } from '../../app/Actions/Account/demo-account-guard'
import { grantSupportViewRole, IMPERSONATION_COOKIE } from '../../app/Actions/Account/impersonation'
import { getAdminImpersonationUsers, postAdminImpersonationStart, postAdminImpersonationStop } from '../../app/Actions/Admin/impersonation-endpoints'
import { postOrders } from '../../app/Actions/Order/endpoints'
import { viewerOf } from '../../app/Actions/Request/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

async function createUser(email: string, name: string, opts: { role?: string, verified?: boolean, superAdmin?: boolean } = {}) {
  const now = new Date().toISOString()
  const [id] = database.seed('users', [{
    name,
    email,
    uuid: crypto.randomUUID(),
    password: await Bun.password.hash('test-password-12345'),
    email_verified_at: opts.verified === false ? null : now,
  }])
  if (opts.role) {
    await db.unsafe('INSERT OR IGNORE INTO roles(name, guard_name, created_at, updated_at) VALUES (?, ?, ?, ?)', [opts.role, 'web', now, now])
    await assignRole({ id }, opts.role, 'web')
  }
  if (opts.superAdmin)
    await grantSupportViewRole(id)
  const token = await createToken(id, 'auth-token', ['*'])
  return { id, email, name, token: token.plainTextToken }
}

function makeRequest(method: string, path: string, cookie: string, body?: unknown, query: Record<string, string> = {}) {
  const headers = new Headers({ cookie, 'x-visitor': 'visitor-test' })
  return {
    method,
    url: `https://tipami.org${path}`,
    headers,
    query,
    body: body ?? {},
    all: async () => body ?? {},
    json: async () => body ?? {},
    getParam: (key: string) => (key === 'slug' ? 'nonna-pia' : ''),
  }
}

function extractCookieValue(setCookieHeader: string | null, name: string): string {
  if (!setCookieHeader)
    return ''
  const match = new RegExp(`${name}=([^;]+)`).exec(setCookieHeader)
  return match ? decodeURIComponent(match[1] as string) : ''
}

describe('Tipami audited admin support-view impersonation', () => {
  test('enforces platform super-admin RBAC, resolves merchant views read-only, blocks writes, and audits start/view/stop', async () => {
    await migrateImpersonationTables()
    await migrateAuditChains()
    const clientNow = new Date().toISOString()
    await db.unsafe(
      'INSERT INTO oauth_clients (name, secret, provider, redirect, personal_access_client, password_client, revoked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['Tipami Personal Access Client', 'test-secret', 'users', 'https://tipami.org', 1, 0, 0, clientNow, clientNow],
    )

    const superAdmin = await createUser('chris@tipami.org', 'Chris Breuer', { role: 'admin', verified: true, superAdmin: true })
    const webAdminOnly = await createUser('ops-only@tipami.org', 'Web Admin', { role: 'admin', verified: true, superAdmin: false })
    const merchant = await createUser('nonna@tipami.test', 'Pia Marchetti', { role: 'merchant', verified: true })
    const customer = await createUser('alex@tipami.test', 'Alex Rivera', { role: 'customer', verified: true })

    // Give Pia Marchetti a restaurant via team ownership.
    const [teamId] = database.seed('teams', [{
      name: 'Nonna Pia Team',
      uuid: crypto.randomUUID(),
    }])
    database.seed('team_members', [{
      team_id: teamId,
      user_id: merchant.id,
      role: 'owner',
      status: 'active',
    }])
    database.seed('businesses', [factory.business({
      name: 'Nonna Pia',
      slug: 'nonna-pia',
      type: 'restaurant',
      city: 'Wuppertal',
      team_id: teamId,
      offers_dine_in: 1,
    })])

    const adminCookie = `auth-token=${encodeURIComponent(superAdmin.token)}`
    const webAdminCookie = `auth-token=${encodeURIComponent(webAdminOnly.token)}`
    const customerCookie = `auth-token=${encodeURIComponent(customer.token)}`

    // 1. Listing impersonatable users requires platform super-admin.
    expect((await getAdminImpersonationUsers(makeRequest('GET', '/api/admin/impersonation/users', customerCookie))).status).toBe(403)
    expect((await getAdminImpersonationUsers(makeRequest('GET', '/api/admin/impersonation/users', webAdminCookie))).status).toBe(403)

    const listRes = await getAdminImpersonationUsers(makeRequest('GET', '/api/admin/impersonation/users', adminCookie))
    expect(listRes.status).toBe(200)
    const listBody = await listRes.json() as { data: Array<{ id: number, email: string, role: string, landingPath: string, businesses: Array<{ slug: string }> }> }
    const listedMerchant = listBody.data.find(entry => entry.id === merchant.id)
    expect(listedMerchant?.role).toBe('merchant')
    expect(listedMerchant?.businesses.map(b => b.slug)).toEqual(['nonna-pia'])
    expect(listedMerchant?.landingPath).toBe('/manage?business=nonna-pia')
    // Admins are excluded from targets.
    expect(listBody.data.some(entry => entry.id === superAdmin.id)).toBe(false)
    expect(listBody.data.some(entry => entry.id === webAdminOnly.id)).toBe(false)

    // 2. Short reasons, self-impersonation, and admin targets are rejected.
    expect((await postAdminImpersonationStart(makeRequest('POST', '/api/admin/impersonation/start', adminCookie, { subjectId: merchant.id, reason: 'short' }))).status).toBe(422)
    expect((await postAdminImpersonationStart(makeRequest('POST', '/api/admin/impersonation/start', adminCookie, { subjectId: superAdmin.id, reason: 'Testing self impersonation rejection' }))).status).toBe(422)
    expect((await postAdminImpersonationStart(makeRequest('POST', '/api/admin/impersonation/start', adminCookie, { subjectId: webAdminOnly.id, reason: 'Testing admin target rejection' }))).status).toBe(403)

    // 3. Valid start issues HttpOnly stacks_impersonation cookie and lands on /manage?business=nonna-pia.
    const startRes = await postAdminImpersonationStart(makeRequest('POST', '/api/admin/impersonation/start', adminCookie, {
      subjectId: merchant.id,
      reason: 'Inspecting Nonna Pia menu and kitchen board',
    }))
    expect(startRes.status).toBe(201)
    const startJson = await startRes.json() as { data: { landingPath: string, subject: { id: number } } }
    expect(startJson.data.landingPath).toBe('/manage?business=nonna-pia')
    expect(startJson.data.subject.id).toBe(merchant.id)
    const impToken = extractCookieValue(startRes.headers.get('set-cookie'), IMPERSONATION_COOKIE)
    expect(impToken.startsWith('stacks_imp_')).toBe(true)

    const bothCookies = `${adminCookie}; ${IMPERSONATION_COOKIE}=${encodeURIComponent(impToken)}`

    // 4. GET /api/me resolves to Pia Marchetti + Nonna Pia + impersonation banner metadata.
    const meRes = await getMe(makeRequest('GET', '/api/me', bothCookies))
    expect(meRes.status).toBe(200)
    const meJson = await meRes.json() as { data: { user: { id: number, email: string }, businesses: Array<{ slug: string }>, impersonation: { active: boolean, actorEmail: string, subjectEmail: string } } }
    expect(meJson.data.user.id).toBe(merchant.id)
    expect(meJson.data.user.email).toBe('nonna@tipami.test')
    expect(meJson.data.businesses.map(b => b.slug)).toEqual(['nonna-pia'])
    expect(meJson.data.impersonation.active).toBe(true)
    expect(meJson.data.impersonation.actorEmail).toBe('chris@tipami.org')
    expect(meJson.data.impersonation.subjectEmail).toBe('nonna@tipami.test')

    // 5. All write operations and nested impersonation are strictly refused.
    expect(await viewerOf(makeRequest('POST', '/api/merchant/nonna-pia/hours', bothCookies))).toBeNull()
    expect((await postBusinessSave(makeRequest('POST', '/api/businesses/nonna-pia/save', bothCookies, { saved: true }))).status).toBe(403)
    expect((await postOrders(makeRequest('POST', '/api/orders', bothCookies, {}))).status).toBe(403)
    expect((await refuseDemoAccount(makeRequest('POST', '/api/account/profile', bothCookies)))?.status).toBe(403)
    expect((await getAdminImpersonationUsers(makeRequest('GET', '/api/admin/impersonation/users', bothCookies))).status).toBe(403)

    // 6. Ending support view revokes the credential, clears cookie, and verifies the hash-chained audit trail.
    const stopRes = await postAdminImpersonationStop(makeRequest('POST', '/api/admin/impersonation/stop', bothCookies))
    expect(stopRes.status).toBe(200)
    expect(stopRes.headers.get('set-cookie')).toContain(`${IMPERSONATION_COOKIE}=;`)
    expect(await viewerOf(makeRequest('GET', '/api/me', bothCookies))).toBeNull()

    const afterStopMe = await getMe(makeRequest('GET', '/api/me', adminCookie))
    expect(afterStopMe.status).toBe(200)
    const afterJson = await afterStopMe.json() as { data: { user: { id: number }, canImpersonate: boolean, impersonation?: unknown } }
    expect(afterJson.data.user.id).toBe(superAdmin.id)
    expect(afterJson.data.canImpersonate).toBe(true)
    expect(afterJson.data.impersonation).toBeUndefined()

    const chain = await verifyAuditChain('auth_privileged_audits')
    expect(chain.status).toBe('ok')
  })
})
