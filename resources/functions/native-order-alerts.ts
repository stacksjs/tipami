import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeApi } from './native-api'
import { onNativeSessionChange } from './native-api'
import { offerAlertPlatform } from './native-courier-offers'
import { nativeLanguage, onNativeLanguageChange } from './native-language'

/*
 * Pushes about orders: a buyer's own, and the new ones of the kitchens they work in.
 *
 * One phone has one sign-up, for one person, holding both. It is made where it
 * first matters (a buyer following their order, an operator opening their
 * board), which is also when the phone asks for permission, and from then on
 * the app keeps it true: a changed token or language is sent again, and once
 * that person is no longer signed in here it is taken back.
 *
 * Courier offers have a sign-up of their own (native-courier-offers.ts), which
 * a courier turns on and off by hand.
 */

type Session = Awaited<ReturnType<NativeApi['bindSession']>>

interface Kitchen { id: number, slug: string }

interface SignUp {
  /** This phone's own ID for the sign-up, and its proof when it takes it back. */
  id: string
  /** Who it is for: the session or guest that was here when it was made. */
  scope: string
  orders: boolean
  /** Every kitchen whose board was opened here, so one restaurant's does not silence another's. */
  kitchens: Kitchen[]
  phase: 'on' | 'stopping'
}

export function nativeOrderAlerts(host: NativeCraft, origin: string) {
  const key = `tipami.order.alerts:${origin}`
  const push = host.push
  const platform = offerAlertPlatform(host)
  const supported = Boolean(platform && push && host.crypto
    && host.capabilities.storageSetIfAbsent && host.capabilities.storageCompareAndSet)

  const read = async () => await host.storage.get<SignUp | false>(key) || null

  async function replace(before: SignUp | null, after: SignUp | false): Promise<void> {
    const saved = before
      ? await host.storage.compareAndSet(key, before, after)
      : await host.storage.setIfAbsent(key, after) || await host.storage.compareAndSet(key, false, after)
    if (!saved)
      throw new Error('The device sign-up changed. Try again.')
  }

  /** Give the server the whole sign-up as it stands. */
  async function register(session: Session, entry: SignUp, token?: string): Promise<void> {
    const body = { deviceId: entry.id, token: token || await push!.register(), platform, locale: nativeLanguage(host), orders: entry.orders }
    const result = await session.send('/api/push/register', 'POST', entry.kitchens.length ? { ...body, businessIds: entry.kitchens.map(kitchen => kitchen.id) } : body)
    if (result.ok) {
      // A board they no longer work was left out, so it stops ringing here.
      const accepted: unknown = result.body?.data?.businessIds
      const kitchens = Array.isArray(accepted) ? entry.kitchens.filter(kitchen => accepted.includes(kitchen.id)) : entry.kitchens
      if (kitchens.length < entry.kitchens.length)
        await replace(entry, { ...entry, kitchens })
      return
    }
    if (entry.kitchens.length && (result.status === 401 || result.status === 403)) {
      if (!entry.orders)
        return stop(session, entry)
      const without: SignUp = { ...entry, kitchens: [] }
      await replace(entry, without)
      return register(session, without, body.token)
    }
    throw new Error('Could not sign this device up for order alerts.')
  }

  /** The ID is proof enough, so this works after the person has gone. */
  async function stop(session: Pick<Session, 'send'>, entry: SignUp): Promise<void> {
    const stopping: SignUp = { ...entry, phase: 'stopping' }
    if (entry.phase !== 'stopping')
      await replace(entry, stopping)
    const result = await session.send('/api/push/unregister', 'POST', { deviceId: entry.id, platform })
    if (!result.ok)
      throw new Error('Could not take back this device\'s order alerts.')
    await replace(stopping, false)
  }

  /** Sign up for a buyer's own orders, a kitchen's, or one next to the other. False when notifications are not allowed. */
  async function enable(session: Session, wants: { orders?: true, kitchen?: Kitchen }): Promise<boolean> {
    if (!supported || !push || !await session.current())
      return false
    // The system asks a person once; after that this answers what they said.
    if (await push.getPermissionStatus() !== 'granted' && await push.requestPermission() !== 'granted')
      return false

    let entry = await read()
    if (entry && (entry.scope !== session.scope || entry.phase === 'stopping')) {
      await stop(session, entry)
      entry = null
    }
    if (!await session.current())
      return false
    const next: SignUp = {
      id: entry?.id ?? await host.crypto!.randomUUID(),
      scope: session.scope,
      orders: Boolean(entry?.orders || wants.orders),
      kitchens: [...(entry?.kitchens ?? []).filter(kitchen => kitchen.id !== wants.kitchen?.id), ...(wants.kitchen ? [wants.kitchen] : [])],
      phase: 'on',
    }
    if (!entry || JSON.stringify(entry) !== JSON.stringify(next))
      await replace(entry, next)
    await register(session, next)
    return true
  }

  /** Make the sign-up true again, whoever is here now. */
  async function refresh(session: Session, token?: string): Promise<void> {
    const entry = await read()
    if (!supported || !entry)
      return
    if (entry.phase === 'on' && entry.scope === session.scope)
      return await push!.getPermissionStatus() === 'granted' ? register(session, entry, token) : stop(session, entry)
    // A guest who signs in goes on hearing about their orders, now as themselves.
    if (entry.phase === 'on' && entry.orders && entry.scope.startsWith('guest:') && session.scope.startsWith('session:')) {
      const theirs: SignUp = { ...entry, scope: session.scope }
      await replace(entry, theirs)
      return register(session, theirs, token)
    }
    await stop(session, entry)
  }

  return { supported, read, enable, refresh }
}

/** Keep the sign-up true while the app runs, and open what a tapped alert is about. */
export function runNativeOrderAlerts(host: NativeCraft, api: Pick<NativeApi, 'origin' | 'bindSession'>): () => void {
  const alerts = nativeOrderAlerts(host, api.origin)
  if (!alerts.supported || !host.push)
    return () => {}

  let pending = Promise.resolve()
  let disposed = false
  const sync = (token?: string) => {
    pending = pending.then(async () => {
      if (!disposed && await alerts.read())
        await alerts.refresh(await api.bindSession(), token)
    }).catch(() => {}) // Tried again the next time the app is opened.
  }
  const open = (event: Event) => {
    const data = (event as CustomEvent<{ category?: string, businessId?: string | number, trackingToken?: string }>).detail
    void (async () => {
      if (data?.category === 'order_milestone') {
        if (/^[a-f0-9]{24}$/.test(String(data.trackingToken)))
          await host.navigation.open(`/track?code=${data.trackingToken}`)
        return
      }
      if (data?.category !== 'kitchen_order' && data?.category !== 'kitchen_escalation')
        return
      const entry = await alerts.read()
      const kitchen = entry?.phase === 'on' ? entry.kitchens.find(({ id }) => id === Number(data.businessId)) : undefined
      if (!disposed && kitchen)
        await host.navigation.open(`/operator/${encodeURIComponent(kitchen.slug)}`)
    })().catch(() => {})
  }
  const stops = [
    host.push.onToken(sync),
    onNativeLanguageChange(host, () => sync()),
    onNativeSessionChange(host, () => sync()),
    host.lifecycle.onStateChange((state) => { if (state === 'active') sync() }),
  ]
  globalThis.addEventListener('craftNotificationResponse', open)
  sync()
  return () => {
    disposed = true
    for (const stop of stops)
      stop()
    globalThis.removeEventListener('craftNotificationResponse', open)
  }
}
