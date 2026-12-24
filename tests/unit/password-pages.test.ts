import { describe, expect, test } from 'bun:test'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/** The two password pages: what each answer of the server shows, and what is sent. */

refreshDatabase()
const { all, answers, button, page, press, settle, shown, type, until, words } = await templatePage()
const LINK = '#token=abc123&email=ada%40example.org'
const inputs = () => all('main form input:not([type="email"])') as HTMLInputElement[]

describe('asking for a link', () => {
  test('sends the address and the language of the page, and does not say whether it is known', async () => {
    const calls = answers(url => url === '/password/forgot' ? Response.json({ message: 'ok' }) : undefined)
    await page('forgot-password.stx', '/nl/forgot-password')
    await settle()
    type(all('main input[type="email"]')[0], ' ada@example.org ')
    await settle()
    press(/Send the link/)
    await until(() => shown(/If there is an account with this address/), 'the answer')
    expect(calls.filter(call => call.method === 'POST').map(call => call.body)).toEqual([{ email: 'ada@example.org', locale: 'nl' }])
  })

  test('asks for an address before it sends, and says what went wrong', async () => {
    let answer = () => Response.json({}, { status: 429 })
    const calls = answers(url => url === '/password/forgot' ? answer() : undefined)
    await page('forgot-password.stx')
    await settle()
    press(/Send the link/)
    await until(() => shown(/Enter your email address/), 'the field error')
    expect(calls.some(call => call.method === 'POST')).toBe(false)

    type(all('main input[type="email"]')[0], 'ada@example.org')
    await settle()
    press(/Send the link/)
    await until(() => shown(/Too many tries/), 'the limit')
    answer = () => { throw new TypeError('offline') }
    press(/Send the link/)
    await until(() => shown(/Could not send the link/), 'the failure')
    expect(button(/Send the link/).disabled).toBe(false)
  })
})

describe('the link in the mail', () => {
  test('sets the password, signs this browser out and leaves the address bar', async () => {
    localStorage.setItem('tipami.auth', 'signed-in:test')
    const calls = answers(url => url.startsWith('/password/') ? Response.json({ message: 'ok' }) : undefined)
    await page('reset-password.stx', `/reset-password${LINK}`)
    await until(() => inputs().length === 2, 'the form')
    expect(calls.find(call => call.url === '/password/verify-token')!.body).toEqual({ token: 'abc123', email: 'ada@example.org' })

    type(inputs()[0], 'short')
    await settle()
    press(/Save the password/)
    await until(() => shown(/Use at least 8/), 'the length')
    type(inputs()[0], 'long enough now')
    type(inputs()[1], 'something else')
    await settle()
    press(/Save the password/)
    await until(() => shown(/are not the same/), 'the difference')
    expect(calls.some(call => call.url === '/password/reset')).toBe(false)

    type(inputs()[1], 'long enough now')
    await settle()
    press(/Save the password/)
    await until(() => shown(/Your new password is saved/), 'the end')
    expect(calls.find(call => call.url === '/password/reset')!.body).toEqual({ token: 'abc123', email: 'ada@example.org', password: 'long enough now', password_confirmation: 'long enough now' })
    expect(window.location.hash).toBe('')
    expect(localStorage.getItem('tipami.auth')).toBeNull()
  })

  test('says a used or expired link is spent, and where to get another', async () => {
    answers(url => url.startsWith('/password/') ? Response.json({}, { status: 400 }) : undefined)
    await page('reset-password.stx', `/reset-password${LINK}`)
    await until(() => shown(/expired or was already used/), 'the answer')
    expect(inputs()).toHaveLength(0)
    expect(all('main a').some(link => link.getAttribute('href')?.endsWith('/forgot-password'))).toBe(true)
    expect(window.location.hash).toBe('')
  })

  test('says so too when there is no link at all', async () => {
    const calls = answers(() => undefined)
    await page('reset-password.stx')
    await until(() => shown(/expired or was already used/), 'the answer')
    expect(calls.some(call => call.url.startsWith('/password/'))).toBe(false)
  })

  test('does not call a link spent because the server could not be asked', async () => {
    let up = false
    answers((url) => {
      if (!url.startsWith('/password/'))
        return undefined
      return up ? Response.json({}) : Promise.reject(new TypeError('offline'))
    })
    await page('reset-password.stx', `/reset-password${LINK}`)
    await until(() => shown(/could not be checked/), 'the failure')
    expect(words()).not.toContain('already used')
    up = true
    press(/^Try again$/)
    await until(() => inputs().length === 2, 'the form')
  })

  test('keeps the form when the server refuses the password', async () => {
    answers(url => url === '/password/verify-token' ? Response.json({}) : url === '/password/reset' ? Response.json({ errors: { password: ['no'] } }, { status: 422 }) : undefined)
    await page('reset-password.stx', `/reset-password${LINK}`)
    await until(() => inputs().length === 2, 'the form')
    for (const field of inputs())
      type(field, 'password123')
    await settle()
    press(/Save the password/)
    await until(() => shown(/Choose a different password/), 'the refusal')
    expect(inputs()).toHaveLength(2)
  })
})
