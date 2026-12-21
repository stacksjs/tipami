import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mailFake, restoreMail, sentEmails } from '@stacksjs/testing'
import LogoutAction from '../../app/Actions/Auth/LogoutAction'
import SocialCallbackAction from '../../app/Actions/Auth/SocialCallbackAction'
import NotifyUser from '../../app/Actions/NotifyUser'
import RobotsAction from '../../app/Actions/RobotsAction'
import SendWelcomeEmail from '../../app/Actions/SendWelcomeEmail'
import frameworkLogout from '../../storage/framework/defaults/app/Actions/Auth/LogoutAction'
import frameworkSocialCallback from '../../storage/framework/defaults/app/Actions/Auth/SocialCallbackAction'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/*
 * The app's own versions of actions the framework ships: what each adds on
 * top of the default, with the default standing in as a fake where running it
 * for real would need a provider or a session the test is not about.
 */

const database = refreshDatabase()
const restores: Array<() => void> = []

afterEach(() => {
  while (restores.length)
    restores.pop()!()
})

function fakeHandle(action: { handle: unknown }, reply: () => unknown) {
  const spy = spyOn(action as { handle: () => Promise<unknown> }, 'handle').mockImplementation(async () => reply())
  restores.push(() => spy.mockRestore())
  return spy
}

describe('signing in with a social provider', () => {
  test('sends a refused sign-in to the storefront account page rather than the framework login page', async () => {
    fakeHandle(frameworkSocialCallback, () => new Response(null, { status: 302, headers: { Location: '/login?social_error=email_unverified' } }))

    const result = await SocialCallbackAction.handle({} as never) as Response

    expect(result.status).toBe(302)
    expect(result.headers.get('Location')).toBe('/account?social_error=1')
  })

  test('leaves a successful hand-off, and any other reply, as the framework made it', async () => {
    const handoff = '/login?redirect=%2Faccount#handoff=abc'
    fakeHandle(frameworkSocialCallback, () => new Response(null, { status: 302, headers: { Location: handoff } }))
    expect((await SocialCallbackAction.handle({} as never) as Response).headers.get('Location')).toBe(handoff)

    restores.pop()!()
    fakeHandle(frameworkSocialCallback, () => new Response('not configured', { status: 404 }))
    expect((await SocialCallbackAction.handle({} as never) as Response).status).toBe(404)
  })
})

describe('signing out', () => {
  function courierPhone(userId: number, deviceId: string) {
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: userId })])
    database.seed('push_devices', [{ uuid: deviceId, user_id: userId, courier_id: courierId, platform: 'ios', token: 'a'.repeat(64), active: 1 }])
  }

  function request(userId: number | null, fields: Record<string, unknown>) {
    return { _authenticatedUser: userId ? { id: userId } : undefined, headers: new Headers(), get: (key: string) => fields[key] }
  }

  test('stops this phone\'s courier offer alerts for the person signing out, then signs out', async () => {
    const [userId] = database.seed('users', [{ name: 'Courier', email: 'courier@example.invalid', password: 'x', uuid: crypto.randomUUID() }])
    const deviceId = crypto.randomUUID()
    courierPhone(userId!, deviceId)
    const signedOut = fakeHandle(frameworkLogout, () => Response.json({ message: 'Successfully logged out' }))

    const result = await LogoutAction.handle(request(userId!, { offer_device: deviceId.toUpperCase() }) as never) as Response

    expect(result.status).toBe(200)
    expect(signedOut).toHaveBeenCalledTimes(1)
    assertDatabaseHas('push_devices', { uuid: deviceId, active: 0, token: `revoked:${deviceId}` })
  })

  test('cannot be used to stop someone else\'s phone', async () => {
    const [owner, other] = database.seed('users', [
      { name: 'Owner', email: 'owner@example.invalid', password: 'x', uuid: crypto.randomUUID() },
      { name: 'Other', email: 'other@example.invalid', password: 'x', uuid: crypto.randomUUID() },
    ])
    const deviceId = crypto.randomUUID()
    courierPhone(owner!, deviceId)
    fakeHandle(frameworkLogout, () => Response.json({}))

    await LogoutAction.handle(request(other!, { offer_device: deviceId }) as never)
    await LogoutAction.handle(request(null, { offer_device: deviceId }) as never)

    assertDatabaseHas('push_devices', { uuid: deviceId, active: 1 })
  })

  test('still signs out when the device names nothing it can forget', async () => {
    const [userId] = database.seed('users', [{ name: 'Buyer', email: 'buyer@example.invalid', password: 'x', uuid: crypto.randomUUID() }])
    const signedOut = fakeHandle(frameworkLogout, () => Response.json({}))

    await LogoutAction.handle(request(userId!, { offer_device: 'not-a-device', activity_tokens: 'junk' }) as never)

    expect(signedOut).toHaveBeenCalledTimes(1)
  })
})

describe('what happens when someone joins', () => {
  test('a welcome email goes to a deliverable address, pointing at discovery, with the name escaped', async () => {
    mailFake()
    restores.push(restoreMail)

    const result = await SendWelcomeEmail.handle({ to: 'new.buyer@gmail.com', name: '<Sam>' } as never)

    expect(result).toMatchObject({ success: true })
    const sent = sentEmails()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe('new.buyer@gmail.com')
    expect(sent[0]!.text).toContain('Hi <Sam>,')
    expect(sent[0]!.text).toMatch(/https?:\/\/[^\s]+\/discover/)
    expect(sent[0]!.html).toContain('Hi &lt;Sam&gt;,')
    expect(sent[0]!.html).not.toContain('<Sam>')
  })

  test('no email is sent to an address that cannot receive one', async () => {
    mailFake()
    restores.push(restoreMail)

    const result = await SendWelcomeEmail.handle({ to: 'buyer@example.invalid', name: 'Sam' } as never)

    expect(result).toMatchObject({ success: true, skipped: true })
    expect(sentEmails()).toHaveLength(0)
  })

  test('a new user is acknowledged from the event payload alone, with no request in sight', async () => {
    expect(await NotifyUser.handle({ id: 4, name: 'Sam' } as never)).toEqual({ success: true })
  })
})

describe('robots.txt', () => {
  test('keeps every crawler out of the whole demonstration site, in every environment', async () => {
    const result = await RobotsAction.handle({} as never) as Response

    expect(result.status).toBe(200)
    expect(await result.text()).toBe('User-agent: *\nDisallow: /\n')
    expect(result.headers.get('Cache-Control')).toBe('public, max-age=86400')
  })
})
