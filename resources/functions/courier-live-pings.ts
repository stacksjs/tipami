import { type CourierBatchReceipt, type CourierClock, type CourierFix, courierPing, uploadCourierRecording } from './courier-recording'

/**
 * Live courier positions from the browser (or a webview without Craft's
 * recorder): what to send, when, and what to do when it does not arrive.
 *
 * - A fix goes out when the courier has moved MIN_DISTANCE_M, and otherwise
 *   only as a heartbeat, often enough to stay live on the buyer's map (the
 *   server shows a fix under two minutes old). A parked courier sends one a
 *   minute instead of one every five seconds.
 * - A fix that did not arrive is queued and retried on a timer with backoff,
 *   and once more when sharing stops, through the batch endpoint with its
 *   original time.
 * - The queue is bounded by coalescing, never by dropping the newest: over
 *   the limit, the older fix that adds least to the path (nearest the one
 *   before it, so a parked courier's repeats go first) is merged away.
 * - Fixes are stamped on the server's clock (courier-recording.ts), and a
 *   refusal is acted on by its code: `off_shift` stops sending, the rest are
 *   final.
 */

export const MIN_DISTANCE_M = 15
export const HEARTBEAT_MS = 60_000
export const QUEUE_LIMIT = 200
export const RETRY_MIN_MS = 5_000
export const RETRY_MAX_MS = 60_000

export interface LivePingOptions {
  /** `/api/courier/{id}` */
  url: string
  clock: CourierClock
  send: (path: string, body: unknown) => Promise<Response>
  minIntervalMs?: number
  heartbeatMs?: number
  minDistanceM?: number
  queueLimit?: number
  /** The server says the courier is off shift: nothing more will be kept. */
  onOffShift?: () => void
  now?: () => number
}

export function distanceMeters(a: Pick<CourierFix, 'latitude' | 'longitude'>, b: Pick<CourierFix, 'latitude' | 'longitude'>): number {
  const rad = Math.PI / 180
  const dLat = (b.latitude - a.latitude) * rad
  const dLng = (b.longitude - a.longitude) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Bring a queue under `limit` by merging away its least informative older fixes. */
export function coalesceFixes(queue: CourierFix[], limit: number): void {
  while (queue.length > limit && queue.length > 2) {
    // Only the older half is thinned: the recent path matters most, and the
    // newest fix is never the one merged.
    const end = Math.max(2, Math.floor(queue.length / 2))
    let candidate = 1
    let nearest = Number.POSITIVE_INFINITY
    for (let index = 1; index < end; index++) {
      const distance = distanceMeters(queue[index - 1]!, queue[index]!)
      if (distance < nearest) {
        nearest = distance
        candidate = index
      }
    }
    queue.splice(candidate, 1)
  }
}

async function json(response: Response): Promise<any> {
  return await response.json().catch(() => null)
}

export function createLivePings(options: LivePingOptions) {
  const now = options.now ?? Date.now
  const minInterval = options.minIntervalMs ?? 5_000
  const heartbeat = options.heartbeatMs ?? HEARTBEAT_MS
  const minDistance = options.minDistanceM ?? MIN_DISTANCE_M
  const limit = options.queueLimit ?? QUEUE_LIMIT
  const queue: CourierFix[] = []
  let last: { fix: CourierFix, at: number } | null = null
  let stopped = false
  let offShift = false
  let flushing: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = RETRY_MIN_MS

  function endShift() {
    if (offShift)
      return
    offShift = true
    options.onOffShift?.()
  }

  function enqueue(fix: CourierFix) {
    queue.push(fix)
    queue.sort((a, b) => a.timestamp - b.timestamp)
    coalesceFixes(queue, limit)
    schedule()
  }

  function schedule(delay = retryDelay) {
    if (timer !== null || stopped || !queue.length)
      return
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, delay)
  }

  function flush(): Promise<void> {
    if (flushing)
      return flushing
    if (!queue.length)
      return Promise.resolve()
    const batch = [...queue]
    flushing = (async () => {
      let outcome: Awaited<ReturnType<typeof uploadCourierRecording>> = 'failed'
      try {
        outcome = await uploadCourierRecording(batch, 0, options.clock, async (positions) => {
          const response = await options.send(`${options.url}/pings`, { positions })
          const body = await json(response)
          options.clock.observe(body?.data?.serverTime ?? body?.serverTime)
          return response.ok ? body?.data as CourierBatchReceipt ?? null : null
        }, (deviceTime) => {
          // Settled: these fixes are the server's now (stored, or refused for good).
          const settled = new Set(batch.filter(fix => Math.floor(fix.timestamp) <= deviceTime))
          for (let index = queue.length - 1; index >= 0; index--) {
            if (settled.has(queue[index]!))
              queue.splice(index, 1)
          }
        })
      }
      catch {
        outcome = 'failed'
      }
      if (outcome === 'off_shift')
        endShift()
      retryDelay = outcome === 'failed' ? Math.min(RETRY_MAX_MS, retryDelay * 2) : RETRY_MIN_MS
    })().finally(() => {
      flushing = null
      schedule()
    })
    return flushing
  }

  async function sendLive(fix: CourierFix) {
    try {
      const response = await options.send(`${options.url}/ping`, courierPing(fix, options.clock))
      const body = await json(response)
      options.clock.observe(body?.data?.serverTime ?? body?.serverTime)
      if (response.ok) {
        retryDelay = RETRY_MIN_MS
        if (queue.length)
          void flush()
        return
      }
      const code = response.status === 422 ? body?.code : undefined
      if (code === 'off_shift')
        endShift()
      else if (code === 'clock_ahead')
        enqueue(fix)
      // Any other 422 is final: the fix itself was refused.
      else if (response.status !== 422)
        enqueue(fix)
    }
    catch {
      enqueue(fix)
    }
  }

  function report(fix: CourierFix): void {
    if (stopped || offShift)
      return
    const at = now()
    if (last) {
      const elapsed = at - last.at
      if (elapsed < minInterval)
        return
      if (elapsed < heartbeat && distanceMeters(last.fix, fix) < minDistance)
        return
    }
    last = { fix, at }
    void sendLive(fix)
  }

  async function stop() {
    if (stopped)
      return
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    // One last attempt for what is queued; the caller keeps what still
    // fails (queued()) for the next time sharing starts.
    await flushing
    await flush()
  }

  /** Take over fixes a previous page queued and could not send. */
  function adopt(fixes: CourierFix[]) {
    for (const fix of fixes) {
      if (Number.isFinite(fix?.latitude) && Number.isFinite(fix?.longitude) && Number.isSafeInteger(Math.floor(fix?.timestamp)))
        queue.push(fix)
    }
    queue.sort((a, b) => a.timestamp - b.timestamp)
    coalesceFixes(queue, limit)
    schedule(0)
  }

  return { report, flush, stop, adopt, queued: () => [...queue], isOffShift: () => offShift }
}
