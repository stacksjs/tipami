import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { defaultsPath } from '@stacksjs/path'
import { makeHash, verifyHash } from '@stacksjs/security'
import { isDemoAccount, withoutDemoAccounts } from '../../app/Actions/Account/demo-account-guard'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import UpdatePasswordAction from '../../app/Actions/Account/UpdatePasswordAction'
import { restoreDemoCredentials } from '../../app/Data/Seed/reconcile'
import frameworkUpdatePassword from '@stacksjs/defaults/app/Actions/Account/UpdatePasswordAction'
import { refreshDatabase } from '../support/database'

/** The published demo logins are shared, so nobody signed in as one may take it away from everybody else. */

const database = refreshDatabase({ auth: true })
const restores: Array<() => void> = []

afterEach(() => {
  while (restores.length)
    restores.pop()!()
})

function person(email: string, fields: Record<string, unknown> = {}): number {
  return database.seed('users', [{ name: 'Somebody', email, password: 'x', uuid: crypto.randomUUID(), ...fields }])[0]!
}

function requestAs(userId: number | null) {
  return { _authenticatedUser: userId ? { id: userId } : undefined, headers: new Headers(), get: () => undefined } as never
}

function countingAction() {
  const calls: unknown[] = []
  const action = withoutDemoAccounts({ name: 'Probe', handle: (request: never) => { calls.push(request); return Response.json({ ok: true }) } })
  return { action, calls }
}

describe('a shared demo account', () => {
  test('is any address on the demo domain, and no other', () => {
    expect(isDemoAccount('customer@tipami.test')).toBe(true)
    expect(isDemoAccount(' Customer@Tipami.test ')).toBe(true)
    expect(isDemoAccount('customer@tipami.test.example.com')).toBe(false)
    expect(isDemoAccount('customer@nottipami.test')).toBe(false)
    expect(isDemoAccount(undefined)).toBe(false)
  })

  test('is refused before the action runs', async () => {
    const { action, calls } = countingAction()
    const result = await action.handle(requestAs(person('customer@tipami.test'))) as Response
    expect(result.status).toBe(403)
    expect(await result.json()).toMatchObject({ code: 'demo_account_locked' })
    expect(calls).toHaveLength(0)
  })

  test('leaves everybody else, signed in or not, to the action', async () => {
    const { action, calls } = countingAction()
    expect((await action.handle(requestAs(person('real@example.invalid'))) as Response).status).toBe(200)
    expect((await action.handle(requestAs(null)) as Response).status).toBe(200)
    expect(calls).toHaveLength(2)
  })

  test('cannot change its password, and the framework action keeps its method and rules', async () => {
    const changed = spyOn(frameworkUpdatePassword as unknown as { handle: () => Promise<unknown> }, 'handle').mockImplementation(async () => Response.json({}))
    restores.push(() => changed.mockRestore())
    expect((await UpdatePasswordAction.handle(requestAs(person('nonna@tipami.test'))) as Response).status).toBe(403)
    expect(changed).not.toHaveBeenCalled()
    expect(UpdatePasswordAction.method).toBe(frameworkUpdatePassword.method)
    expect(UpdatePasswordAction.validations).toEqual(frameworkUpdatePassword.validations)
  })

  test('every action that could take the account away is guarded', async () => {
    const actions = [
      ...['UpdatePassword', 'UpdateProfile', 'RequestEmailChange', 'ListSessions', 'RevokeSession'].map(name => `Account/${name}`),
      ...['DeleteAccount', 'EnableTwoFactor', 'DisableTwoFactor', 'GenerateTwoFactorSecret', 'RegenerateTwoFactorRecoveryCodes', 'GenerateRegistration', 'VerifyRegistration', 'PasskeyRegistrationOptions', 'PasskeyRegistration', 'LogoutAll', 'DataExport', 'CreateToken'].map(name => `Auth/${name}`),
    ]
    const demo = person('amma@tipami.test')
    for (const name of actions) {
      expect(existsSync(defaultsPath(`app/Actions/${name}Action.ts`)), name).toBe(true)
      const { default: action } = await import(`../../app/Actions/${name}Action`)
      expect((await action.handle(requestAs(demo)) as Response).status, name).toBe(403)
    }
  })
})

describe('putting the published sign-in back', () => {
  const read = (id: number) => database.connection().query<{ password: string, two_factor_enabled: number, two_factor_secret: string | null }, [number]>('SELECT password, two_factor_enabled, two_factor_secret FROM users WHERE id = ?').get(id)!

  test('repairs a changed password, a second factor and a passkey', async () => {
    const id = person('customer@tipami.test', { password: await makeHash('taken-over'), two_factor_enabled: 1, two_factor_secret: 'secret' })
    database.seed('passkeys', [{ id: 'key-1', cred_public_key: 'x', user_id: id, webauthn_user_id: 'w' }])
    expect(await restoreDemoCredentials()).toBe(1)
    const user = read(id)
    expect(await verifyHash(DEMO_PASSWORD, user.password)).toBe(true)
    expect(user).toMatchObject({ two_factor_enabled: 0, two_factor_secret: null })
    expect(database.connection().query('SELECT id FROM passkeys').all()).toEqual([])
    expect(await restoreDemoCredentials()).toBe(0)
  })

  test('leaves a real account alone', async () => {
    const id = person('real@example.invalid', { password: await makeHash('mine'), two_factor_enabled: 1, two_factor_secret: 'mine' })
    expect(await restoreDemoCredentials()).toBe(0)
    expect(read(id)).toMatchObject({ two_factor_enabled: 1, two_factor_secret: 'mine' })
  })
})
