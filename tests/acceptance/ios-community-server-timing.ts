import { strict as assert } from 'node:assert'
import { availableParallelism, loadavg } from 'node:os'
import { basename } from 'node:path'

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

async function sampleProcesses() {
  const child = Bun.spawn(['/bin/ps', '-A', '-o', 'pid=,ppid=,pcpu=,state=,comm='], {
    stdout: 'pipe',
    stderr: 'ignore',
    signal: AbortSignal.timeout(2_000),
  })
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
  if (code !== 0)
    return { unavailable: true } as const

  // Use the executable name without its path. Do not sample command arguments.
  const processes = stdout.split('\n').flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/.exec(line)
    return row
      ? [{ pid: Number(row[1]), parent: Number(row[2]), cpu: Number(row[3]), state: row[4], name: basename(row[5]!.trim()) }]
      : []
  })
  return {
    cpus: availableParallelism(),
    running: processes.filter(process => process.state?.startsWith('R')).length,
    blocked: processes.filter(process => process.state?.startsWith('U')).length,
    topCpu: processes.sort((left, right) => right.cpu - left.cpu).slice(0, 8),
  }
}

// The XCTest controller can be stalled while the runner still executes other processes.
// Keep the sample clock and socket work out of the controller to distinguish the two.
let due = performance.now()
let lastProcessSampleAt = -Infinity
while (true) {
  const startedAt = Date.now()
  const schedulingDelayMs = Math.max(0, Math.round(performance.now() - due))
  const [api, storefront] = await Promise.all([probe(targets.api), probe(targets.storefront)])
  const load = loadavg()[0]
  const stalled = schedulingDelayMs >= timeoutMs || api.elapsedMs >= timeoutMs || storefront.elapsedMs >= timeoutMs
  const sampleDue = stalled && performance.now() - lastProcessSampleAt >= 30_000
  if (sampleDue)
    lastProcessSampleAt = performance.now()
  const processes = sampleDue ? await sampleProcesses().catch(() => ({ unavailable: true } as const)) : undefined
  console.log(JSON.stringify({ startedAt, schedulingDelayMs, oneMinuteLoad: load, api, storefront, processes }))

  due = Math.max(due + intervalMs, performance.now())
  await Bun.sleep(Math.max(0, due - performance.now()))
}
