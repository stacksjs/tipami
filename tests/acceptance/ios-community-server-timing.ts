import { strict as assert } from 'node:assert'
import { loadavg } from 'node:os'

const storefront = new URL(Bun.env.APP_URL ?? '')
const apiPort = Number(Bun.env.PORT_API)
assert.equal(storefront.hostname, '127.0.0.1', 'The sampler only probes the local acceptance storefront')
assert(Number.isInteger(apiPort) && apiPort > 0 && apiPort <= 65_535, 'The local acceptance API needs a valid port')

const targets = {
  api: new URL('/api/me', `http://127.0.0.1:${apiPort}`),
  storefront: new URL('/api/me', storefront),
}
const intervalMs = 5_000
const timeoutMs = 3_000

async function probe(url: URL) {
  const start = performance.now()
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    await response.arrayBuffer()
    return { status: response.status, elapsedMs: Math.round(performance.now() - start) }
  }
  catch (error) {
    return {
      failure: error instanceof Error && error.name === 'TimeoutError' ? 'deadline' : 'transport',
      elapsedMs: Math.round(performance.now() - start),
    }
  }
}

// The XCTest controller can be stalled while the runner still executes other processes.
// Keep the sample clock and socket work out of the controller to distinguish the two.
let due = performance.now()
while (true) {
  const startedAt = Date.now()
  const schedulingDelayMs = Math.max(0, Math.round(performance.now() - due))
  const [api, storefront] = await Promise.all([probe(targets.api), probe(targets.storefront)])
  console.log(JSON.stringify({ startedAt, schedulingDelayMs, oneMinuteLoad: loadavg()[0], api, storefront }))

  due = Math.max(due + intervalMs, performance.now())
  await Bun.sleep(Math.max(0, due - performance.now()))
}
