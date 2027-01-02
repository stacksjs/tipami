import { describe, expect, spyOn, test } from 'bun:test'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/** Signing in, and what the account page shows when it cannot tell who is there. */

refreshDatabase()
const { all, answers, button, down, page, press, render, settle, shown, signedIn, type, until, words } = await templatePage()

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

  test('routes to /password/change when an operator-provisioned password must be replaced', async () => {
    const replaced: string[] = []
    const spy = spyOn(window.location, 'replace').mockImplementation((url: string | URL) => { replaced.push(String(url)) })
    try {
      const calls = server(url => url === '/login'
        ? Response.json({ access_token: 'temp-token', user: ada, password_change_required: true })
        : undefined)
      await page('account.stx', '/account?next=%2Fadmin')
      await signIn()
      await until(() => replaced.length === 1, 'the password change redirect')
      expect(replaced).toEqual(['/password/change?next=%2Fadmin'])
      expect(calls.some(call => call.url === '/api/account/link')).toBe(false)
      expect(localStorage.getItem('tipami.auth')).toMatch(/^signed-in:/)
    }
    finally {
      spy.mockRestore()
    }
  })

  test('password/change lets a signed-in user replace a temporary password and continue', async () => {
    const replaced: string[] = []
    const spy = spyOn(window.location, 'replace').mockImplementation((url: string | URL) => { replaced.push(String(url)) })
    try {
      const calls = answers((url, init) => {
        if (url === '/me')
          return Response.json({ id: 1, name: 'Ada', email: 'ada@example.test', password_change_required_at: '2026-12-29 10:00:00' })
        if (url === '/me/password' && init?.method === 'PUT')
          return Response.json({ message: 'Your password was changed.' })
        if (url === '/api/account/link' && init?.method === 'POST')
          return Response.json({ data: {} })
        return undefined
      })
      await page('password/change.stx', '/password/change?next=%2Fadmin')
      await until(() => all('main input[name="current_password"]').length === 1, 'the password change form')
      type(all('main input[name="current_password"]')[0], 'temporary-pass-123')
      type(all('main input[name="password"]')[0], 'permanent-pass-456')
      type(all('main input[name="password_confirmation"]')[0], 'permanent-pass-456')
      await settle()
      all('main form button[type="submit"]')[0]!.click()
      await until(() => shown(/Your new password is saved/), 'the saved confirmation')
      expect(calls.find(call => call.url === '/me/password')?.body).toEqual({
        current_password: 'temporary-pass-123',
        password: 'permanent-pass-456',
        password_confirmation: 'permanent-pass-456',
      })
      expect(calls.some(call => call.url === '/api/account/link')).toBe(true)
      press(/^Continue$/)
      await until(() => replaced.length === 1, 'continue navigation')
      expect(replaced).toEqual(['/admin'])
    }
    finally {
      spy.mockRestore()
    }
  })

  test('password/change recovers automatically from a 403 CSRF mismatch and retries once', async () => {
    let attempts = 0
    const calls = answers((url, init) => {
      if (url === '/me')
        return Response.json({ id: 1, name: 'Ada', email: 'ada@example.test', password_change_required_at: '2026-12-29 10:00:00' })
      if (url === '/api/csrf') {
        document.cookie = 'X-CSRF-Token=refreshed-csrf-token'
        return new Response(null, { status: 204 })
      }
      if (url === '/me/password' && init?.method === 'PUT') {
        attempts++
        if (attempts === 1)
          return Response.json({ error: 'Forbidden', message: 'CSRF token mismatch' }, { status: 403 })
        return Response.json({ message: 'Your password was changed.' })
      }
      if (url === '/api/account/link' && init?.method === 'POST')
        return Response.json({ data: {} })
      return undefined
    })
    await page('password/change.stx', '/password/change')
    await until(() => all('main input[name="current_password"]').length === 1, 'the password change form')
    type(all('main input[name="current_password"]')[0], 'temporary-pass-123')
    type(all('main input[name="password"]')[0], 'permanent-pass-456')
    type(all('main input[name="password_confirmation"]')[0], 'permanent-pass-456')
    await settle()
    all('main form button[type="submit"]')[0]!.click()
    await until(() => shown(/Your new password is saved/), 'the saved confirmation after CSRF retry')
    expect(attempts).toBe(2)
    expect(calls.some(call => call.url === '/api/csrf')).toBe(true)
  })

  test('password/change surfaces 401 session expiry with a sign-in link and 403 server messages', async () => {
    answers((url, init) => {
      if (url === '/me')
        return Response.json({ id: 1, name: 'Ada', email: 'ada@example.test' })
      if (url === '/me/password' && init?.method === 'PUT')
        return Response.json({ error: 'Unauthorized', message: 'Invalid token' }, { status: 401 })
      return undefined
    })
    await page('password/change.stx', '/password/change')
    await until(() => all('main input[name="current_password"]').length === 1, 'the password change form')
    type(all('main input[name="current_password"]')[0], 'temporary-pass-123')
    type(all('main input[name="password"]')[0], 'permanent-pass-456')
    type(all('main input[name="password_confirmation"]')[0], 'permanent-pass-456')
    await settle()
    all('main form button[type="submit"]')[0]!.click()
    await until(() => shown(/Your sign-in expired/), 'the session expired alert')
    expect(all('main [role="alert"] a[href="/account"]').length).toBe(1)
  })
})

describe('the Co-op Pass on the account page', () => {
  const offer = { billing: 'subscription', currency: 'usd', monthlyCents: 799, minOrderCents: 1500, serviceFeeDiscountPercent: 50 }
  const owned = { status: 'active', currency: 'usd', monthlyCents: 799, currentPeriodEnd: '2027-01-20T12:00:00.000Z', ends: false, demo: false }

  /** Somebody signed in, with this pass; `write` answers the POSTs and may change it. */
  async function account(first: object | null, write: (url: string, body: any, set: (pass: object | null) => void) => Response | Promise<Response>, at = '/account?tab=pass', sold: object | null = offer) {
    let pass = first
    const me = signedIn({ user: ada })
    const calls = answers((url, init) => {
      if (init?.method === 'POST' && url.includes('/membership/'))
        return write(url, JSON.parse(String(init.body ?? '{}')), (next) => { pass = next })
      if (url === '/api/account')
        return Response.json({ data: { ...empty, user: ada } })
      if (url === '/api/me')
        return Response.json({ data: me })
      return url.startsWith('/api/membership') ? Response.json({ data: { offer: sold, pass } }) : undefined
    })
    await page('account.stx', at)
    await until(() => shown(/^\s*Co-op Pass/), 'the pass')
    return calls
  }

  test('sells a month, for the price and the cover it really has', async () => {
    let scrolled = 0
    // On the class very-happy-dom puts it on, wherever that is above a <section>.
    let prototype = Object.getPrototypeOf(document.createElement('section'))
    while (prototype && !Object.hasOwn(prototype, 'scrollIntoView'))
      prototype = Object.getPrototypeOf(prototype)
    prototype ??= Object.prototype
    const original = Object.getOwnPropertyDescriptor(prototype, 'scrollIntoView')
    Object.defineProperty(prototype, 'scrollIntoView', { configurable: true, writable: true, value(this: HTMLElement) { scrolled += Number(this.id === 'coop-pass') } })
    try {
      const calls = await account(null, () => Response.json({ message: 'Not today' }, { status: 503 }))
      await until(() => shown(/\$7\.99 a month/), 'the price')
      await until(() => scrolled === 1, 'the page to come to the pass')
      expect(shown(/orders of \$15\.00 or more.*50% off the service fee/)).toBe(true)
      expect(words()).not.toMatch(/year/i)
      press(/^Join$/)
      await until(() => shown(/Not today/), 'the reason')
      expect(calls.find(call => call.url === '/api/membership/activate')!.body).toEqual({ currency: 'usd', returnPath: '/account?tab=pass' })
      expect(button(/^Join$/).disabled).toBe(false)
    }
    finally {
      if (original)
        Object.defineProperty(prototype, 'scrollIntoView', original)
      else
        delete prototype.scrollIntoView
    }
  })

  test('cancels only after a second yes, and says until when it lasts', async () => {
    let lost = true
    const calls = await account(owned, (_url, _body, set) => {
      if (lost)
        return Promise.reject(new TypeError('offline'))
      set({ ...owned, ends: true })
      return Response.json({ data: { ok: true, endsAt: owned.currentPeriodEnd } })
    })
    await until(() => shown(/Renews on January 20, 2027 for \$7\.99/), 'the renewal')
    press(/^Cancel the pass$/)
    await until(() => shown(/You keep the pass until January 20, 2027/), 'the question')
    expect(calls.some(call => call.url === '/api/membership/cancel')).toBe(false)
    press(/^Yes, cancel/)
    await until(() => shown(/Could not cancel the Co-op Pass/), 'the failure')
    lost = false
    press(/^Yes, cancel/)
    await until(() => shown(/Ends on January 20, 2027/), 'the end date')
    expect(shown(/^Cancelled\. You keep the pass/)).toBe(true)
    expect(all('button').some(each => /Cancel the pass/.test(each.textContent ?? ''))).toBe(false)
  })

  test('a failed payment can be paid again or ended', async () => {
    await account({ ...owned, status: 'suspended' }, () => Response.json({}, { status: 500 }))
    await until(() => shown(/The last payment did not go through/), 'the reason')
    expect(button(/^Pay again$/).disabled).toBe(false)
    press(/^Cancel the pass$/)
    await until(() => shown(/ends right away/), 'the question')
  })

  test('coming back from Stripe switches it on, once Stripe has confirmed', async () => {
    let confirmed = false
    const calls = await account(null, (_url, body, set) => {
      if (!confirmed || body.checkoutSessionId !== 'cs_test_abc')
        return Response.json({ message: 'Stripe has not confirmed it yet.' }, { status: 402 })
      set(owned)
      return Response.json({ data: { ok: true, pass: { active: true } } })
    }, '/account?membership=cs_test_abc')
    await until(() => shown(/Stripe has not confirmed it yet/), 'the wait')
    expect(window.location.search).toBe('')
    // Nobody is offered to pay twice while the first payment is open.
    expect(all('button').some(each => /^\s*Join/.test(each.textContent ?? ''))).toBe(false)
    confirmed = true
    press(/^Check the payment again$/)
    await until(() => shown(/Renews on/), 'the pass')
    expect(calls.filter(call => call.url === '/api/membership/activate')).toHaveLength(2)
  })

  test('says it is not on sale instead of offering it', async () => {
    await account(null, () => Response.json({}), '/account?tab=pass', null)
    await until(() => shown(/not available right now/), 'the answer')
    expect(all('button').some(each => /^\s*Join/.test(each.textContent ?? ''))).toBe(false)
  })

  test('hides the pass section on plain /account when not on sale and not owned', async () => {
    const me = signedIn({ user: ada })
    answers((url) => {
      if (url === '/api/account')
        return Response.json({ data: { ...empty, user: ada } })
      if (url === '/api/me')
        return Response.json({ data: me })
      return url.startsWith('/api/membership') ? Response.json({ data: { offer: null, pass: null } }) : undefined
    })
    await page('account.stx', '/account')
    await settle(60)
    expect(all('[data-testid="account-pass"]')).toEqual([])
  })
})

describe('where the pass is advertised', () => {
  const adverts = '<main><HomeQuickHub regionName="Los Angeles" regionCountry="US" homePathPrefix="/de" discoverHref="/de/discover?x=1" /><DineOutDiscovery regionSlug="los-angeles" /></main>'
  const passLinks = () => all('main a').map(link => link.getAttribute('href')).filter(href => href?.includes('/account'))
  const advertSources = () => ['[data-testid="home-quick-hub"]', '[data-testid="membership-pass-ticket"]']
    .filter(selector => all(`${selector} a`).some(link => link.getAttribute('href')?.includes('/account')))

  test('only where it can be bought, and every advert leads to it', async () => {
    const before = process.env.TIPAMI_ALLOW_DEMO_PASS
    answers(() => Response.json({ data: [] }))
    try {
      delete process.env.TIPAMI_ALLOW_DEMO_PASS
      await render(adverts)
      await settle()
      expect(passLinks()).toEqual([])
      process.env.TIPAMI_ALLOW_DEMO_PASS = 'true'
      await render(adverts)
      await until(() => advertSources().length === 2, 'the adverts')
      expect(passLinks().length).toBeGreaterThanOrEqual(2)
      for (const href of passLinks())
        expect(href).toEndWith('/account?tab=pass')
    }
    finally {
      if (before === undefined)
        delete process.env.TIPAMI_ALLOW_DEMO_PASS
      else
        process.env.TIPAMI_ALLOW_DEMO_PASS = before
    }
  })
})

describe('the Co-op Pass card', () => {
  const people = { ada, bob: { id: 2, name: 'Bob', email: 'bob@example.test' } }
  const card = () => words(document.querySelector('[data-testid="account-pass"]')!)

  test('is read once somebody signs in, and starts over for the next person', async () => {
    let who: keyof typeof people | null = null
    const calls = answers((url, init) => {
      if (url === '/login') {
        who = JSON.parse(String(init!.body)).email.split('@')[0] as keyof typeof people
        return Response.json({ access_token: `signed-${who}`, user: people[who] })
      }
      if (url === '/logout')
        who = null
      if (init?.method === 'POST')
        return Response.json({ data: {} })
      if (url === '/api/account')
        return Response.json({ data: { ...empty, user: who && people[who] } })
      if (url === '/api/me' && who)
        return Response.json({ data: { ...signedIn(), user: people[who] } })
      if (url.startsWith('/api/membership') && who) {
        return Response.json({ data: {
          offer: { billing: 'subscription', currency: 'usd', monthlyCents: 999, minOrderCents: 1500, serviceFeeDiscountPercent: 40 },
          pass: who === 'ada' ? { status: 'active', currency: 'usd', monthlyCents: 999, currentPeriodEnd: '2027-01-15T12:00:00Z', ends: false, demo: false } : null,
        } })
      }
    })
    const passReads = () => calls.filter(call => call.url.startsWith('/api/membership')).length
    const enter = async (name: keyof typeof people) => {
      await until(form, 'the form')
      type(all('main input[type="email"]')[0], people[name].email)
      type(document.querySelector('[id="account-password"]'), 'a long password')
      await settle()
      all('main form button[type="submit"]')[0]!.click()
      await until(() => heading(new RegExp(people[name].name)), name)
    }

    await page('account.stx')
    await settle()
    expect(passReads()).toBe(0)
    await enter('ada')
    await until(() => /Renews on January 15, 2027/.test(card()), 'the pass of Ada')
    expect(passReads()).toBe(1)

    press(/^Sign out/)
    await enter('bob')
    await until(() => passReads() === 2, 'the pass of Bob')
    await settle()
    expect(card()).not.toContain('January 15')
  }, 30_000)
})
