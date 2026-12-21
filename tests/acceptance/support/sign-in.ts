import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { Cdp } from '@stacksjs/testing/browser'
import type { startAndroidDevice } from '../android-device'
import { strict as assert } from 'node:assert'
import { click, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../../app/Actions/Account/surfaces'
import { createNativeApi } from '../../../resources/functions/native-api'

/**
 * Signing a seeded demo account in, once per platform.
 *
 * Every flow that needs someone signed in used to type the same email and
 * password sequence itself, so a change to the account form meant editing two
 * dozen files. These are the one copy of each: the storefront form, the
 * native API a phone talks to, and the Account tab on iOS and Android.
 */

export interface WebSignInOptions {
  /** Open `${origin}/account` first. Leave it out when the page already shows a sign-in form. */
  origin?: string
  /** The form to fill. The account page's is `main form`; the operations sign-in page's is `form`. */
  form?: string
  password?: string
  /** Run after the fields are filled and before the form is sent. */
  beforeSubmit?: () => Promise<unknown>
  /** What being signed in looks like here. By default, the session the storefront keeps. */
  signedIn?: () => Promise<unknown>
  label?: string
  timeoutMs?: number
}

/** Sign in through the storefront's account form, as a person would: click, type, submit. */
export async function signInOnWeb(cdp: Cdp, email: string, options: WebSignInOptions = {}): Promise<void> {
  if (options.origin)
    await cdp.send('Page.navigate', { url: `${options.origin}/account` })
  const form = options.form ?? 'main form'
  for (const [type, value] of [['email', email], ['password', options.password ?? DEMO_PASSWORD]] as const) {
    await click(cdp, `${form} input[type=${type}]`)
    await cdp.send('Input.insertText', { text: value })
  }
  await options.beforeSubmit?.()
  await click(cdp, `${form} button[type=submit]:not([disabled])`)
  await waitFor(options.signedIn ?? (() => cdp.evaluate<boolean>('Boolean(localStorage.getItem("tipami.auth"))')), options.timeoutMs ?? 15_000, {
    label: options.label ?? `${email} signs in`,
  })
}

/**
 * A native API client signed in as `email`, the way the phone app holds a
 * session: a token in secure storage. Pass `visitor` to start from a known
 * browser key; otherwise the client makes its own, as a fresh install does.
 */
export async function signInThroughNativeApi(origin: string, email: string, options: { visitor?: string, password?: string } = {}) {
  const storage = new Map<string, string>(options.visitor ? [['tipami.visitor', options.visitor]] : [])
  const client = createNativeApi({
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage: {
      get: key => storage.get(key),
      set: (key, value) => { storage.set(key, value) },
      setIfAbsent(key, value) {
        if (storage.has(key))
          return false
        storage.set(key, value)
        return true
      },
    },
  }, origin)
  const login = await client.send('/login', 'POST', { email, password: options.password ?? DEMO_PASSWORD })
  assert(login.ok && typeof login.body?.access_token === 'string', `Sign ${email} into the demo fixture`)
  await client.saveToken(login.body.access_token)
  return client
}

interface SignInLabels {
  /** The sign-in button, in the language the flow runs in. */
  signIn?: string
  /** What the signed-in account shows, in the same language. */
  signedIn?: string
  password?: string
}

function withDefaults(labels: SignInLabels): Required<SignInLabels> {
  return { signIn: 'Sign in', signedIn: 'Sign out', password: DEMO_PASSWORD, ...labels }
}

/**
 * The Account screen's sign-in on iOS, as simulator steps: from the screen
 * already open to the signed-in account.
 */
export function signInOnIos(email: string, labels: SignInLabels = {}): SimulatorStep[] {
  const { signIn, signedIn, password } = withDefaults(labels)
  return [
    { command: 'scrollto', text: 'native-account-email' },
    { command: 'typeid', id: 'native-account-email', text: email },
    { command: 'typeid', id: 'native-account-password', text: password },
    { command: 'return' },
    { command: 'scrollto', text: signIn },
    { command: 'tapexact', text: signIn },
    { command: 'expectexact', text: signedIn, seconds: 45 },
  ]
}

/** The Account screen's sign-in on Android: from the screen already open to the signed-in account. */
export async function signInOnAndroid(
  device: Awaited<ReturnType<typeof startAndroidDevice>>,
  email: string,
  labels: SignInLabels = {},
): Promise<void> {
  const { signIn, signedIn, password } = withDefaults(labels)
  await device.enterText('native-account-email', email)
  await device.enterText('native-account-password', password, false)
  await device.press(signIn)
  await device.visible(signedIn, 'up')
}
