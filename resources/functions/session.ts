import type { SecureStorageApi } from '@stacksjs/mobile'
import { craftRoot, hasNativeMobileHost, whenBridgeReady } from '@stacksjs/mobile/browser'
import { readSessionHandoffCode, stripSessionHandoff } from '@stacksjs/composables/session-handoff'
import { formatMoney } from '../../app/Shared/money'
import { adoptLegacyStorage } from '../lib/storage-keys'

// Before anything reads a key: carry over what a Smakelo-era build stored.
adoptLegacyStorage()

/**
 * Who this browser is, and proof it is the one asking.
 *
 * Both of these were copy-pasted into a dozen views. They are the same two
 * facts every interactive surface needs, and having twelve copies meant a fix
 * to one of them was a fix to one of them.
 */

/** Read the current server-issued token, preferring the last duplicate to match server csrfCookieToken(). */
export function csrfToken(): string {
  const raw = typeof document !== 'undefined' ? document.cookie : ''
  if (!raw)
    return ''

  let token = ''
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1)
      continue
    if (part.slice(0, separator).trim() !== 'X-CSRF-Token')
      continue
    const value = part.slice(separator + 1).trim()
    if (!value)
      continue
    try {
      token = decodeURIComponent(value)
    }
    catch {
      token = value
    }
  }

  return token
}

let csrfRefresh: Promise<string> | undefined

/** Shared by simultaneous writes and by payment resuming in a system browser. */
export function refreshCsrfCookie(force = false): Promise<string> {
  // A stalled shared refresh would otherwise block every subsequent write.
  if (force)
    csrfRefresh = undefined
  csrfRefresh ??= fetch('/api/csrf', {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: force ? { 'X-Stacks-Csrf-Refresh': '1' } : undefined,
    signal: AbortSignal.timeout(20_000),
  })
    .then((response) => {
      const token = csrfToken()
      if (!response.ok || !token)
        throw new Error('Could not start a secure browser session')
      return token
    })
    .finally(() => { csrfRefresh = undefined })
  return csrfRefresh
}

/**
 * A token standing in for the account this demo does not have.
 *
 * Minted once and kept, so a person's own reviews, saved places, orders and
 * shares survive a reload. It identifies a browser, not a person, and is
 * forgeable; see `app/Actions/Visitor/identity.ts` for what rests on it.
 */
let inMemoryVisitorToken: string | undefined

function createVisitorToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function visitorToken(): string {
  try {
    const saved = localStorage.getItem('tipami.visitor')

    if (saved)
      return saved

    const token = inMemoryVisitorToken ?? createVisitorToken()

    localStorage.setItem('tipami.visitor', token)

    return token
  }
  catch {
    // Keep checkout and payment tied to the same guest while this page is open.
    return inMemoryVisitorToken ??= createVisitorToken()
  }
}

const browserAuthKey = 'tipami.auth'
const signedInPrefix = 'signed-in:'
let nativeToken = ''
let nativeSession: Promise<void> | undefined

export function resetNativeSessionForTests(): void {
  nativeToken = ''
  nativeSession = undefined
}

/**
 * In a browser the session is an HttpOnly cookie, out of any script's reach.
 *
 * The sign-in, registration, two-factor and social handoff answers set it
 * (`auth-token`, HttpOnly, SameSite=Lax, Secure on https), the API reads it
 * when a request carries no bearer, and `/logout` clears it. What the page
 * keeps is only a marker that someone signed in here, a random value made at
 * sign-in: it tells the page to show the account, and it changes with every
 * sign-in so work started for one person can tell it is stale. It opens
 * nothing. A bearer an older build kept here is replaced by a marker the
 * first time it is read, so a script can no longer find it.
 */
function browserToken(): string {
  try {
    const saved = localStorage.getItem(browserAuthKey) ?? ''
    if (!saved || saved.startsWith(signedInPrefix))
      return saved
    const marker = signedInMarker()
    localStorage.setItem(browserAuthKey, marker)
    return marker
  }
  catch {
    return ''
  }
}

function signedInMarker(): string {
  return signedInPrefix + createVisitorToken()
}

function clearBrowserToken(): void {
  try {
    localStorage.removeItem(browserAuthKey)
  }
  catch {}
}

async function nativeAuthStore() {
  await whenBridgeReady()
  const store = craftRoot()?.secureStorage as SecureStorageApi | undefined
  if (!store)
    throw new Error('Native session storage is unavailable')

  // A staging or preview host in the same shell has its own session.
  return { store, key: `tipami.session:${globalThis.location.origin}` }
}

async function persistNativeToken(store: SecureStorageApi, key: string, token: string): Promise<void> {
  await store.set(key, token)
  if (await store.get(key) !== token)
    throw new Error('Native session could not be saved')
}

/** A bearer an older build kept in the WebView's storage, adopted into the keychain once. */
function legacyBrowserBearer(): string {
  try {
    const saved = localStorage.getItem(browserAuthKey) ?? ''
    return saved.startsWith(signedInPrefix) ? '' : saved
  }
  catch {
    return ''
  }
}

async function hydrateNativeSession(): Promise<void> {
  const { store, key } = await nativeAuthStore()
  const stored = await store.get(key)
  if (stored) {
    nativeToken = stored
  }
  else {
    const legacy = legacyBrowserBearer()
    if (legacy) {
      await persistNativeToken(store, key, legacy)
      nativeToken = legacy
    }
  }
  clearBrowserToken()
}

/** Read the bearer already available to this page. */
export function authToken(): string {
  return hasNativeMobileHost() ? nativeToken : browserToken()
}

/** Wait for the secure store before making the first authenticated request. */
export async function loadAuthToken(): Promise<string> {
  if (!hasNativeMobileHost())
    return browserToken()

  nativeSession ??= hydrateNativeSession().catch(() => {
    nativeSession = undefined
  })
  await nativeSession
  return nativeToken
}

export async function setAuthToken(token: string): Promise<void> {
  const bearer = String(token ?? '')
  if (hasNativeMobileHost()) {
    await loadAuthToken()
    const { store, key } = await nativeAuthStore()
    await persistNativeToken(store, key, bearer)
    nativeToken = bearer
    clearBrowserToken()
    return
  }

  // The cookie the answer set is the session; the page keeps only the marker.
  if (!bearer) {
    clearBrowserToken()
    return
  }
  try {
    localStorage.setItem(browserAuthKey, signedInMarker())
  }
  catch {
    // A browser that blocks storage can still use guest ordering.
  }
}

export async function clearAuthToken(): Promise<void> {
  if (hasNativeMobileHost()) {
    await loadAuthToken()
    const { store, key } = await nativeAuthStore()
    await store.delete(key)
    nativeToken = ''
    if (await store.get(key))
      throw new Error('Native session could not be removed')
  }
  clearBrowserToken()
}

/** What a browser keeps for the device rather than the person: display preferences. */
const DEVICE_KEYS = new Set(['tipami.theme', 'tipami.a11y.v1'])

/**
 * Forget everything this browser kept for the person who signed out.
 *
 * Baskets (with their placement keys), the guest identity those baskets and
 * guest orders hang off, rescue attempts, a group-order name, recent
 * searches, a courier's queued positions: on a shared computer every one of
 * them is the previous person's, so the next person starts as a new guest.
 * Only display preferences stay.
 */
export function forgetBrowserBuyer(): void {
  inMemoryVisitorToken = undefined
  for (const read of [() => globalThis.localStorage, () => globalThis.sessionStorage]) {
    try {
      const storage = read()
      const keys: string[] = []
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index)
        if (key?.startsWith('tipami.') && !DEVICE_KEYS.has(key))
          keys.push(key)
      }
      for (const key of keys)
        storage.removeItem(key)
    }
    catch {
      // Storage is blocked: there is nothing kept to forget.
    }
  }
  // The header's basket count reads storage; tell it the baskets are gone.
  globalThis.dispatchEvent?.(new Event('tipami:cart-changed'))
}

function isCsrfFailure(status: number, bodyText: string): boolean {
  if (status === 419)
    return true
  if (status !== 403 || !bodyText)
    return false
  try {
    const parsed = JSON.parse(bodyText) as { code?: string, message?: string, error?: string }
    if (parsed.code === 'CSRF_MISMATCH')
      return true
    return String(parsed.message ?? parsed.error ?? '').toLowerCase().includes('csrf')
  }
  catch {
    return bodyText.toLowerCase().includes('csrf')
  }
}

/**
 * Send a mutating request and recover once from a stale/rotated CSRF cookie
 * (for example after sign-in rotated `X-CSRF-Token` or a tab sat open).
 */
async function writeWithCsrfRetry(execute: (headers: Record<string, string>) => Promise<Response>): Promise<Response> {
  const first = await execute(await writeHeaders())
  if (first.ok || (first.status !== 403 && first.status !== 419))
    return first

  const text = await first.clone().text().catch(() => '')
  if (!isCsrfFailure(first.status, text))
    return first

  try {
    await refreshCsrfCookie(true)
    return await execute(await writeHeaders())
  }
  catch {
    return first
  }
}

/** POST JSON with every token this request could need. */
export async function send(url: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const payload = JSON.stringify(body ?? {})
  return writeWithCsrfRetry((headers) => {
    headers['Content-Type'] = 'application/json'
    return fetch(url, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: payload,
      signal,
    })
  })
}

/** The tokens every write carries, without saying what kind of body follows. */
async function writeHeaders(): Promise<Record<string, string>> {
  const bearer = hasNativeMobileHost() ? await loadAuthToken() : ''
  const headers: Record<string, string> = {
    'Accept': 'application/json',
    'x-csrf-token': csrfToken() || await refreshCsrfCookie(),
    'x-visitor': visitorToken(),
  }

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return headers
}

/**
 * POST a form, files and all, with the tokens `send` carries.
 *
 * No `Content-Type` here on purpose: a multipart body needs a boundary only
 * the browser knows, and it writes the header itself when it is left alone.
 */
export async function upload(url: string, form: FormData, signal?: AbortSignal): Promise<Response> {
  return writeWithCsrfRetry(headers =>
    fetch(url, { method: 'POST', headers, credentials: 'same-origin', body: form, signal }))
}

/** PATCH JSON, with the same tokens. */
export async function patch(url: string, body?: unknown): Promise<Response> {
  const payload = JSON.stringify(body ?? {})
  return writeWithCsrfRetry((headers) => {
    headers['Content-Type'] = 'application/json'
    return fetch(url, {
      method: 'PATCH',
      headers,
      credentials: 'same-origin',
      body: payload,
    })
  })
}

/** PUT JSON, with the same tokens. */
export async function put(url: string, body?: unknown): Promise<Response> {
  const payload = JSON.stringify(body ?? {})
  return writeWithCsrfRetry((headers) => {
    headers['Content-Type'] = 'application/json'
    return fetch(url, {
      method: 'PUT',
      headers,
      credentials: 'same-origin',
      body: payload,
    })
  })
}

/** DELETE, with the same tokens. */
export async function discard(url: string, body?: unknown): Promise<Response> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return writeWithCsrfRetry((headers) => {
    if (payload !== undefined)
      headers['Content-Type'] = 'application/json'
    return fetch(url, { method: 'DELETE', headers, credentials: 'same-origin', body: payload })
  })
}

/** The invite credentials stay in the fragment and never travel in a request URL. */
export function courierInvitationChallenge(): string {
  const fragment = globalThis.location?.hash.slice(1) ?? ''
  return new URLSearchParams(fragment).has('courier-invite') ? fragment : ''
}

const socialInviteKey = 'tipami.social-invite'
const socialInviteLifetime = 10 * 60_000

/** Validate a relative post-login destination path, blocking protocol-relative open redirects. */
export function safeNextPath(raw: string | null | undefined): string {
  const value = String(raw || '').trim()
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || /[\t\r\n]/.test(value))
    return ''
  return value
}

export function socialSignInUrl(provider: string, nextPath?: string): string {
  const next = safeNextPath(nextPath)
  const accountPath = globalThis.location.pathname
  // Account exchanges the one-use OAuth handoff before opening the destination.
  const redirectTo = next ? accountPath + '?' + new URLSearchParams({ next }) : accountPath
  return `/auth/${encodeURIComponent(provider)}?redirect_to=${encodeURIComponent(redirectTo)}`
}

export function rememberSocialInvitation(challenge: string): void {
  try {
    if (challenge)
      sessionStorage.setItem(socialInviteKey, JSON.stringify({ challenge, expiresAt: Date.now() + socialInviteLifetime }))
    else
      sessionStorage.removeItem(socialInviteKey)
  }
  catch {}
}

export function takeSocialSignInReturn(): { code: string | null } | null {
  const url = new URL(globalThis.location.href)
  const code = readSessionHandoffCode(url.hash)
  if (!new URLSearchParams(url.hash.slice(1)).has('stx_handoff') && !url.searchParams.has('social_error'))
    return null

  url.searchParams.delete('social_error')
  url.hash = stripSessionHandoff(url.hash)
  try {
    const saved = sessionStorage.getItem(socialInviteKey)
    sessionStorage.removeItem(socialInviteKey)
    const invite = saved ? JSON.parse(saved) : null
    if (invite?.expiresAt > Date.now() && typeof invite.challenge === 'string' && !url.hash)
      url.hash = invite.challenge
  }
  catch {}

  globalThis.history.replaceState(globalThis.history.state, '', url.href)
  return { code }
}

/** Cents to something a person reads, in the market's currency and active locale. A refund or a discount keeps its minus. */
export function money(cents: number, currency = 'usd'): string {
  const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : ''
  return formatMoney(Number(cents) || 0, currency, docLang || 'en')
}

/** GET, carrying the same tokens `send` does. */
export async function apiGet(url: string, cache?: RequestCache, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'Accept': 'application/json', 'x-visitor': visitorToken() }
  // A browser's session travels in its HttpOnly cookie (see browserToken).
  const bearer = hasNativeMobileHost() ? await loadAuthToken() : ''

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return fetch(url, { headers, credentials: 'same-origin', cache, signal })
}

/**
 * Who is signed in, what they run, and which screens that opens.
 *
 * The operator pages used to take their subject out of the URL - `/manage`
 * wanted `?business=<slug>` - which asked a restaurant owner to know a slug.
 * Now they ask this and resolve themselves.
 *
 * Cached for the life of the page: five surfaces call it on load and the
 * answer cannot change between them. A failure is not an answer: it is tried
 * again twice, and never kept, so one lost request does not leave somebody
 * looking signed out until they reload.
 */
let pending: Promise<MeState | null> | null = null
let unanswered = false

/**
 * Whether the last `me()` came back empty because nobody could be asked,
 * rather than because the visitor is not signed in. A browser's sign-in marker
 * outlives its session, so `authToken()` cannot tell the two apart.
 */
export function accountUnavailable(): boolean {
  return unanswered
}

export interface MeImpersonation {
  active: true
  sessionId: string
  actorId: number
  actorName: string
  actorEmail: string
  subjectId: number
  subjectName: string
  subjectEmail: string
  reason: string
  expiresAt: number
}

export interface MeState {
  user: { id: number, name: string, email: string }
  roles: string[]
  permissions: string[]
  businesses: Array<{ id: number, slug: string, name: string, type: string, city: string, offersDineIn: boolean, role: string }>
  courier: { id: number, name: string } | null
  surfaces: Array<{ key: string, href: string, businessSlug?: string }>
  canImpersonate?: boolean
  impersonation?: MeImpersonation | null
}

export function me(): Promise<MeState | null> {
  if (!pending) {
    let asking: Promise<MeState | null> | null = null
    asking = (async () => {
      unanswered = false
      const token = hasNativeMobileHost() ? await loadAuthToken() : browserToken()
      if (!token)
        return null

      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0)
          await new Promise(resolve => setTimeout(resolve, attempt * 700))
        const response = await apiGet('/api/me').catch(() => null)
        const answer = response?.ok ? await response.json().catch(() => null) : null
        if (answer)
          return answer.data as MeState
        // A refusal is an answer: this visitor is not signed in.
        if (response && response.status < 500 && response.status !== 429 && !response.ok)
          return null
      }
      if (pending === asking)
        pending = null
      unanswered = true
      return null
    })()
    pending = asking
  }

  return pending
}

/** Announced on `window` whenever the signed-in account may have changed. */
export const ACCOUNT_CHANGED = 'tipami:account-changed'
export const WALLET_CHANGED = 'tipami:wallet-changed'

/**
 * Forget the cached account, after signing in or out.
 *
 * And say so. The header shows the signed-in person's name and stays on
 * screen while the router swaps the page beneath it, so it asked who was
 * signed in exactly once: after signing in it went on offering "Sign in", and
 * after signing out it went on greeting somebody who had left, until the next
 * full page load. Anything that shows who is signed in listens for this.
 */
export function forgetMe(): void {
  pending = null
  globalThis.dispatchEvent?.(new Event(ACCOUNT_CHANGED))
}

/** Say the buyer's wallet changed (a code redeemed), so a balance on screen reads it again. */
export function walletChanged(): void {
  globalThis.dispatchEvent?.(new Event(WALLET_CHANGED))
}

/** Whether a permission is among the ones this account holds. */
export function may(state: MeState | null, permission: string): boolean {
  return Boolean(state?.permissions.includes(permission))
}
