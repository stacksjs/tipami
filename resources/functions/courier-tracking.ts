import { getNativeMobileBridge, lifecycle, location, onResume, permissions } from '@stacksjs/mobile'
import { type CourierFix, courierPing, uploadCourierRecording } from './courier-recording'
import { send } from './session'

export interface TrackingHandle {
  stop: () => Promise<void>
  native: boolean
}

const positionOptions = { enableHighAccuracy: true, maximumAge: 5000 }

/**
 * Report live positions in either shell. Craft can also record positions while
 * the page is suspended and upload them with their original timestamps.
 */
export function startTracking(courierId: number, minIntervalMs = 5000): Promise<TrackingHandle> {
  return openTracking(courierId, minIntervalMs, false)
}

/** Resume the recording the signed-in courier previously started on this device. */
export function restoreTracking(courierId: number, minIntervalMs = 5000): Promise<TrackingHandle | null> {
  return openTracking(courierId, minIntervalMs, true)
}

const memoryStorage = new Map<string, string>()

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  }
  catch {
    return memoryStorage.get(key) ?? null
  }
}

function safeSet(key: string, value: string): void {
  memoryStorage.set(key, value)
  try {
    localStorage.setItem(key, value)
  }
  catch {}
}

function safeRemove(key: string): void {
  memoryStorage.delete(key)
  try {
    localStorage.removeItem(key)
  }
  catch {}
}

function openTracking(courierId: number, minIntervalMs: number, restoreOnly: false): Promise<TrackingHandle>
function openTracking(courierId: number, minIntervalMs: number, restoreOnly: true): Promise<TrackingHandle | null>
async function openTracking(courierId: number, minIntervalMs: number, restoreOnly: boolean): Promise<TrackingHandle | null> {
  if (!restoreOnly && getNativeMobileBridge()?.platform === 'android' && await permissions.request('location') !== 'granted')
    throw new Error('Location permission was denied')

  const firstPosition = restoreOnly ? null : await location.getCurrentPosition(positionOptions)
  const url = `/api/courier/${courierId}`
  const cursorKey = `tipami.track.cursor.${courierId}`
  const recordingKey = `tipami.track.recording.${courierId}`
  const pendingWebPings: Array<ReturnType<typeof courierPing>> = []
  let lastSentAt = -Infinity
  let stopped = false
  let recordingStopped = false
  let drainInFlight: Promise<boolean> | null = null
  let flushingWeb = false

  function drainRecording(expectedId: string): Promise<boolean> {
    if (drainInFlight)
      return drainInFlight

    drainInFlight = (async () => {
      const since = Number(safeGet(cursorKey) || 0)
      const recorded = await location.readRecording({ expectedId, since })
      return await uploadCourierRecording(recorded, since, async (positions) => {
        const response = await send(`${url}/pings`, { positions })
        if (!response.ok)
          return false
        const { data } = await response.json().catch(() => ({ data: null }))
        return data?.accepted + data?.rejected === positions.length
      }, timestamp => safeSet(cursorKey, String(timestamp)))
    })().catch(() => false).finally(() => { drainInFlight = null })

    return drainInFlight
  }

  async function acknowledge(expectedId: string): Promise<boolean> {
    if (!await drainRecording(expectedId) || !await location.acknowledgeRecording({ expectedId }))
      return false

    safeRemove(recordingKey)
    return true
  }

  async function startRecording(): Promise<string | null> {
    if (!location.supportsRecordingIntentIdentity())
      return null

    const savedId = safeGet(recordingKey)
    if (savedId) {
      const state = await location.getRecordingState({ expectedId: savedId })
      if (state.id === savedId) {
        if (state.active) {
          const running = state.paused ? await location.resumeRecording({ expectedId: savedId }) : state
          return running.id === savedId && running.active && !running.paused ? savedId : null
        }
        if (!await acknowledge(savedId))
          return null
      }
    }

    if (restoreOnly)
      return null

    // Persist the identity before asking Craft to start so a resumed page can
    // recover its own recording without claiming another courier's data.
    const requestedId = savedId && safeGet(recordingKey) ? savedId : crypto.randomUUID()
    safeSet(recordingKey, requestedId)
    const state = await location.startRecording({ ...positionOptions, recordingId: requestedId })
    return state.active && state.id === requestedId ? requestedId : null
  }

  async function flushPendingWebPings(): Promise<void> {
    if (flushingWeb || pendingWebPings.length === 0)
      return
    flushingWeb = true
    try {
      const batch = pendingWebPings.slice(0, 100)
      const res = await send(`${url}/pings`, { positions: batch })
      if (res.ok)
        pendingWebPings.splice(0, batch.length)
    }
    catch {}
    finally {
      flushingWeb = false
    }
  }

  function report(position: CourierFix): void {
    const now = Date.now()
    if (stopped || now - lastSentAt < minIntervalMs)
      return

    lastSentAt = now
    const ping = courierPing(position)
    void send(`${url}/ping`, ping).then((res) => {
      if (!res.ok) {
        if (pendingWebPings.length < 200)
          pendingWebPings.push(ping)
      }
      else if (pendingWebPings.length > 0) {
        void flushPendingWebPings()
      }
    }).catch(() => {
      if (pendingWebPings.length < 200)
        pendingWebPings.push(ping)
    })
  }

  const currentRecording = restoreOnly ? await startRecording() : await startRecording().catch(() => null)
  if (restoreOnly && !currentRecording)
    return null

  // Native tracking publishes directly from the durable recording. A separate
  // watch can drop a new fix during its throttle window or send it twice.
  const watchId = currentRecording ? null : location.watchPosition(report, positionOptions)
  if (watchId !== null && firstPosition)
    report(firstPosition)
  if (restoreOnly && currentRecording)
    void drainRecording(currentRecording)
  const timer = currentRecording ? setInterval(() => drainRecording(currentRecording), minIntervalMs) : null

  async function syncOnForeground() {
    // An earlier upload may have read the recording before the latest fix.
    await drainInFlight
    if (currentRecording && !stopped)
      await drainRecording(currentRecording)
  }

  const stopListeningForResume = currentRecording ? onResume(() => { void syncOnForeground() }) : null
  const stopListeningForState = currentRecording ? lifecycle.onStateChange((state) => {
    if (state === 'active')
      void syncOnForeground()
  }) : null

  return {
    native: Boolean(currentRecording),
    async stop() {
      if (!stopped) {
        stopped = true
        if (timer !== null)
          clearInterval(timer)
        stopListeningForResume?.()
        stopListeningForState?.()
        if (watchId !== null)
          location.clearWatch(watchId)
      }

      if (currentRecording && !recordingStopped) {
        await location.stopRecording({ expectedId: currentRecording })
        recordingStopped = true
        // An earlier interval read may have started before the last fix.
        await drainInFlight
        await acknowledge(currentRecording)
      }
    },
  }
}
