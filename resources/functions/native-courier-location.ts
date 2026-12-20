import type { NativeCraft } from '@stacksjs/stx/native'
import { type CourierBatchReceipt, createCourierClock, uploadCourierRecording } from './courier-recording'
import type { NativeApi } from './native-api'

type Session = Awaited<ReturnType<NativeApi['bindSession']>>
type Phase = 'starting' | 'active' | 'stopping' | 'stopped'
type PowerMode = 'default' | 'saver' | 'auto'

interface Recording {
  id: string
  courierId: number
  scope: string
  phase: Phase
  cursor: number
  /** On a delivery leg (a pickup or drop-off to reach): track at full accuracy. */
  leg?: boolean
}

/**
 * Craft's recorder, with `setRecordingPowerMode` where the host has it. The
 * stx bridge types predate it, so it is optional here and checked at runtime.
 */
type RecordingLocation = NonNullable<NativeCraft['location']> & {
  setRecordingPowerMode?: (options: { expectedId: string, powerMode: PowerMode }) => Promise<unknown>
}

/**
 * How hard the recorder works the GPS. On a leg the buyer watches the courier
 * move, so it records at full accuracy, unless the phone itself is saving
 * power (`auto`). Between legs, on shift and waiting for an offer, a coarse
 * fix is enough to offer the nearest courier, so it relaxes (`saver`).
 */
export function courierRecordingPower(onLeg: boolean): { enableHighAccuracy: boolean, powerMode: PowerMode } {
  return { enableHighAccuracy: onLeg, powerMode: onLeg ? 'auto' : 'saver' }
}

/** Upload at most this often while the app is in the background; live needs a fix under two minutes old. */
export const BACKGROUND_UPLOAD_INTERVAL_MS = 15_000

function recordingConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'RECORDING_CONFLICT'
}

function acknowledgedRecording(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'RECORDING_NOT_FOUND'
}

/**
 * Screens own permission prompts and explicit starts/stops. The app entrypoint
 * owns uploads across tabs. Both use the same durable journal; Craft owns the
 * actual positions and keeps stopped recordings until we acknowledge them.
 */
export function nativeCourierLocation(host: NativeCraft, origin: string) {
  const key = `tipami.courier.location:${origin}`
  const location = host.location as RecordingLocation | undefined
  // Power modes need a host that has them (`auto` is refused by older ones).
  const powerModes = Boolean(host.capabilities.locationRecordingPowerMode)
  const supported = Boolean(location && host.crypto
    && host.capabilities.locationRecordingOwnership
    && host.capabilities.locationRecordingIntentIdentity
    && host.capabilities.storageCompareAndSet
    && host.capabilities.storageSetIfAbsent)

  async function records(): Promise<Recording[]> {
    return await host.storage.get<Recording[]>(key) ?? []
  }

  async function write(change: (list: Recording[]) => Recording[] | undefined): Promise<boolean> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = await host.storage.get<Recording[]>(key)
      const after = change(before ?? [])
      if (!after)
        return false
      const saved = before === null
        ? await host.storage.setIfAbsent(key, after)
        : await host.storage.compareAndSet(key, before, after)
      if (saved)
        return true
    }
    throw new Error('Location sharing changed on another screen. Try again.')
  }

  async function replace(id: string, change: (recording: Recording) => Recording | null | undefined) {
    return write((list) => {
      const before = list.find(recording => recording.id === id)
      if (!before)
        return
      const after = change(before)
      if (after === undefined)
        return
      return after ? list.map(recording => recording.id === id ? after : recording) : list.filter(recording => recording.id !== id)
    })
  }

  function recordingOptions(id: string, onLeg: boolean) {
    const power = courierRecordingPower(onLeg)
    return powerModes
      ? { recordingId: id, ...power }
      : { recordingId: id, enableHighAccuracy: power.enableHighAccuracy }
  }

  async function start(courierId: number, session: Session, onLeg = false) {
    if (!supported || !location || !host.crypto)
      throw new Error('This app build does not support background location sharing.')
    if (!session.scope.startsWith('session:') || !await session.current())
      throw new Error('Sign in as a courier before sharing your location.')
    const id = await host.crypto.randomUUID()
    const entry: Recording = { id, courierId, scope: session.scope, phase: 'starting', cursor: 0, leg: onLeg }
    const reserved = await write(list => list.every(recording => recording.phase === 'stopped') ? [...list, entry] : undefined)
    if (!reserved)
      throw new Error('Stop the current location recording before starting another.')

    let nativeStarted = false
    try {
      if (!await session.current()) {
        await replace(id, () => null)
        throw new Error('Your account changed. Open Courier again.')
      }
      let state
      try {
        state = await location.startRecording(recordingOptions(id, onLeg))
      }
      catch (cause) {
        if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'PERMISSION_DENIED') {
          await replace(id, () => null)
          throw Object.assign(new Error('Allow location access to share your position.'), { code: cause.code })
        }
        // A timed-out call may still have started the recorder. Keep the
        // intent unless the host confirms it has no recording with this ID.
        try {
          state = await location.getRecordingState({ expectedId: id })
        }
        catch (error) {
          if (recordingConflict(error) || acknowledgedRecording(error))
            await replace(id, () => null)
          throw cause
        }
      }
      if (state.id !== id)
        throw new Error('Could not confirm which location recording started.')
      nativeStarted = state.active
      const saved = await replace(id, recording => recording.phase === 'starting'
        ? { ...recording, phase: state.active ? 'active' : 'stopped' }
        : undefined)
      if (state.active && (!saved || !await session.current())) {
        throw new Error('Your account changed. Open Courier again.')
      }
      if (!state.active)
        throw new Error('Location recording did not start. Check your location permissions.')
    }
    catch (error) {
      if (nativeStarted) {
        // If the journal write itself failed, still stop the recorder we just
        // started. A saved intent can be reconciled when storage returns.
        await location.stopRecording({ expectedId: id }).then(async (state) => {
          if (state.id === id && !state.active)
            await replace(id, recording => ({ ...recording, phase: 'stopped' }))
        }).catch(() => {})
      }
      throw error instanceof Error ? error : new Error('Could not start location sharing.')
    }
  }

  async function stop(recording: Recording, recoverStart = false) {
    if (!location)
      throw new Error('Location sharing is unavailable.')
    if (recording.phase === 'starting' && !recoverStart)
      throw new Error('Wait for location sharing to finish starting, then try again.')

    const stopped = await replace(recording.id, current => current.phase === 'stopped'
      ? undefined
      : { ...current, phase: 'stopping' })
    if (!stopped)
      return

    try {
      const state = await location.stopRecording({ expectedId: recording.id })
      if (state.id !== recording.id || state.active)
        throw new Error('Could not confirm that location sharing stopped.')
    }
    catch (error) {
      if (acknowledgedRecording(error) || (recoverStart && recordingConflict(error))) {
        await replace(recording.id, () => null)
        return
      }
      throw error
    }
    await replace(recording.id, current => ({ ...current, phase: 'stopped' }))
  }

  /**
   * Follow the courier onto and off a delivery leg: full accuracy while
   * there is a stop to reach, relaxed in between. A host without power modes
   * keeps the accuracy the recording started with.
   */
  async function setLeg(courierId: number, onLeg: boolean) {
    for (const recording of await records()) {
      if (recording.courierId !== courierId || recording.phase !== 'active' || Boolean(recording.leg) === onLeg)
        continue
      if (powerModes && location?.setRecordingPowerMode)
        await location.setRecordingPowerMode({ expectedId: recording.id, powerMode: courierRecordingPower(onLeg).powerMode })
      await replace(recording.id, current => current.phase === 'active' ? { ...current, leg: onLeg } : undefined)
    }
  }

  /** Stop every recording of this courier: the shift ended, or the server says they are off shift. */
  async function stopCourier(courierId: number) {
    for (const recording of await records()) {
      if (recording.courierId === courierId && recording.phase !== 'stopped')
        await stop(recording, recording.phase === 'starting')
    }
  }

  return { supported, records, start, stop, replace, setLeg, stopCourier }
}

export async function stopNativeCourierLocationBeforeSignOut(host: NativeCraft, origin: string) {
  const journal = nativeCourierLocation(host, origin)
  for (const recording of await journal.records()) {
    if (recording.phase !== 'stopped')
      await journal.stop(recording)
  }
}

/** Upload only as the courier identified by the signed-in server session. */
export function runNativeCourierLocation(host: NativeCraft, api: Pick<NativeApi, 'origin' | 'bindSession'>): () => void {
  const journal = nativeCourierLocation(host, api.origin)
  const location = host.location
  if (!location || !journal.supported)
    return () => {}

  let disposed = false
  let running = false
  let again = false
  let owner: { scope: string, courierId: number | null } | undefined
  let recoverStarts = true
  let lastBackgroundSync = Number.NEGATIVE_INFINITY
  const clock = createCourierClock()

  // A courier's phone is usually locked in a pocket or a mount on the run, so
  // uploads go on in the background: Craft keeps the app running while it
  // records location (background location on iOS, a foreground service on
  // Android). There they go at most every BACKGROUND_UPLOAD_INTERVAL_MS.
  const foreground = () => host.lifecycle.getState() === 'active'

  async function sync(fromTimer = false) {
    if (disposed)
      return
    if (fromTimer && !foreground()) {
      if (Date.now() - lastBackgroundSync < BACKGROUND_UPLOAD_INTERVAL_MS)
        return
      lastBackgroundSync = Date.now()
    }
    if (running) {
      again = true
      return
    }
    running = true
    try {
      let list = await journal.records()
      const pendingConfirmations = list.filter(entry => entry.phase === 'active' || (recoverStarts && entry.phase === 'starting'))
      recoverStarts = false
      if (pendingConfirmations.length) {
        // Native recording can stop while Tipami stays open. Only recover
        // a pending start on the first run, when it belongs to an old runtime.
        for (const recording of pendingConfirmations) {
          try {
            const state = await location!.getRecordingState({ expectedId: recording.id })
            const phase = state.active ? 'active' : 'stopped'
            if (state.id === recording.id && phase !== recording.phase)
              await journal.replace(recording.id, entry => entry.phase === recording.phase
                ? { ...entry, phase }
                : undefined)
          }
          catch (error) {
            if (recordingConflict(error) || acknowledgedRecording(error))
              await journal.replace(recording.id, entry => entry.phase === recording.phase ? null : undefined)
          }
        }
        list = await journal.records()
      }
      if (!list.length)
        return
      const session = await api.bindSession()
      for (const recording of list) {
        if (recording.phase === 'stopping' || (recording.phase === 'active' && recording.scope !== session.scope))
          await journal.stop(recording).catch(() => {})
      }
      if (!session.scope.startsWith('session:'))
        return
      if (owner?.scope !== session.scope) {
        const result = await session.send('/api/me')
        if (!result.ok && result.status !== 401 && result.status !== 403)
          return
        owner = { scope: session.scope, courierId: result.body?.data?.courier?.id ?? null }
      }
      for (const recording of await journal.records()) {
        if (disposed || !await session.current())
          return
        if (recording.courierId !== owner?.courierId) {
          if (recording.phase === 'active')
            await journal.stop(recording).catch(() => {})
          continue
        }
        if (recording.phase !== 'active' && recording.phase !== 'stopped')
          continue
        let fixes
        try {
          const options = { expectedId: recording.id, since: recording.cursor }
          fixes = await location!.readRecording(options)
        }
        catch (error) {
          if (recording.phase === 'stopped' && acknowledgedRecording(error))
            await journal.replace(recording.id, () => null)
          continue
        }
        const outcome = await uploadCourierRecording(fixes, recording.cursor, clock, async (positions) => {
          if (disposed)
            return null
          const response = await session.send(`/api/courier/${recording.courierId}/pings`, 'POST', { positions })
          if (response.status === 401 || response.status === 403)
            owner = undefined
          return response.ok ? response.body?.data as CourierBatchReceipt ?? null : null
        }, async (cursor) => {
          await journal.replace(recording.id, entry => ({ ...entry, cursor: Math.max(entry.cursor, cursor) }))
        })
        // Off shift, the server keeps nothing new: stop recording rather than
        // drain the battery for fixes it will refuse.
        if (outcome === 'off_shift' && recording.phase === 'active')
          await journal.stop(recording).catch(() => {})
        if (outcome !== 'failed' && recording.phase === 'stopped' && await location!.acknowledgeRecording({ expectedId: recording.id }))
          await journal.replace(recording.id, () => null)
      }
    }
    catch {
      // Failed reads or uploads leave the cursor and native archive available
      // for the next foreground retry.
    }
    finally {
      running = false
      if (again) {
        again = false
        void sync()
      }
    }
  }

  const onActive = host.lifecycle.onStateChange((state) => {
    if (state === 'active')
      void sync()
  })
  const timer = setInterval(() => void sync(true), 5_000)
  void sync()
  return () => {
    disposed = true
    onActive()
    clearInterval(timer)
  }
}
