import { describe, expect, test } from 'bun:test'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/** Signing in, and what the account page shows when it cannot tell who is there. */

refreshDatabase()
const { all, answers, button, down, page, press, settle, shown, signedIn, type, until, words } = await templatePage()

const empty = { user: null, providers: [], carries: { saved: 0, orders: 0, reviews: 0, shares: 0 } }
const ada = { id: 1, name: 'Ada', email: 'ada@example.test' }
const form = () => all('main input[type="email"]').length === 1
const heading = (text: RegExp) => all('main h1').some(node => text.test(node.textContent ?? ''))

/** A server with one account, which signs in with the given answers to POSTs. */
function server(posts: (url: string, body: any) => Response | undefined) {
  let current: typeof ada | null = null
  const calls = answers((url, init) => {
    if (init?.method === 'POST') {
      const answer = posts(url, JSON.parse(String(init.body ?? '{}')))
      if (answer?.headers.get('x-session'))
        current = ada
      return answer ?? Response.json({ data: {} })
    }
    if (url === '/api/account')
      return Response.json({ data: { ...empty, user: current } })
    return url === '/api/me' && current ? Response.json({ data: { ...signedIn(), user: ada } }) : undefined
  })
  return calls
}
const session = () => Response.json({ access_token: 'signed', user: ada }, { headers: { 'x-session': '1' } })

async function signIn() {
  await until(form, 'the form')
  type(all('main input[type="email"]')[0], 'ada@example.test')
  type(document.querySelector('[id="account-password"]'), 'a long password')
  await settle()
  all('main form button[type="submit"]')[0]!.click()
}

describe('an account that could not be read', () => {
  test('is not asked for a password, and is there after another try', async () => {
    const account = signedIn({ user: ada })
    let up = false
    answers(url => !up ? down() : url === '/api/account' ? Response.json({ data: { ...empty, user: ada } }) : url === '/api/me' ? Response.json({ data: account }) : undefined)
    await page('account.stx')
    await until(() => shown(/Could not load your account/), 'the failure')
    expect(form()).toBe(false)
    up = true
    press(/^Try again$/)
    await until(() => heading(/Ada/), 'the account')
    expect(form()).toBe(false)
  })

  test('a visitor the server does not know gets the form', async () => {
    answers(url => url === '/api/account' ? Response.json({ data: empty }) : undefined)
    await page('account.stx')
    await until(form, 'the form')
    expect(shown(/Could not load your account/)).toBe(false)
  })
})

describe('an account with two-factor sign-in', () => {
  test('asks for the code after the password, and signs in with it', async () => {
    const calls = server((url, body) => url === '/login'
      ? Response.json({ requires_two_factor: true, challenge_token: 'open-1' })
      : url === '/verify-two-factor-login' ? body.code === '123456' ? session() : Response.json({}, { status: 422 }) : undefined)
    await page('account.stx')
    await signIn()
    await until(() => heading(/Enter your verification code/), 'the code step')
    expect(form()).toBe(false)
    // There is no session yet, so nothing may act as if there were.
    expect(calls.some(call => call.url === '/api/account/link')).toBe(false)
    expect(localStorage.getItem('tipami.auth')).toBeNull()

    const field = () => all('main input[name="code"]')[0]
    type(field(), '12')
    await settle()
    press(/^Verify$/)
    await until(() => shown(/Enter the 6-digit code/), 'the refusal')
    expect(calls.some(call => call.url === '/verify-two-factor-login')).toBe(false)

    type(field(), '123 456')
    await settle()
    press(/^Verify$/)
    await until(() => heading(/Ada/), 'the account')
    expect(calls.find(call => call.url === '/verify-two-factor-login')!.body).toEqual({ challenge_token: 'open-1', code: '123456' })
  })

  test('starts over after a wrong code, which spends the challenge', async () => {
    server(url => url === '/login'
      ? Response.json({ requires_two_factor: true, challenge_token: 'open-2' })
      : url === '/verify-two-factor-login' ? Response.json({}, { status: 401 }) : undefined)
    await page('account.stx')
    await signIn()
    await until(() => heading(/Enter your verification code/), 'the code step')
    type(all('main input[name="code"]')[0], '000000')
    await settle()
    press(/^Verify$/)
    await until(form, 'the form')
    expect(words()).toContain('That code did not work or the sign-in expired.')
  })

  test('asks for the code after a provider signed them in, too', async () => {
    const calls = server(url => url === '/auth/handoff'
      ? Response.json({ requires_two_factor: true, challenge_token: 'open-3' })
      : url === '/verify-two-factor-login' ? session() : undefined)
    await page('account.stx', `/account#stx_handoff=${'a1'.repeat(32)}`)
    await until(() => calls.some(call => call.url === '/auth/handoff'), 'the handoff')
    await until(() => heading(/Enter your verification code/), 'the code step')
    expect(words()).not.toContain('Sign-in could not be completed')
    type(all('main input[name="code"]')[0], 'recovery-code-1')
    await settle()
    press(/^Verify$/)
    await until(() => heading(/Ada/), 'the account')
    expect(button(/Sign out/)).toBeDefined()
  })
})
