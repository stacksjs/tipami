import { strict as assert } from 'node:assert'
import { availableParallelism, loadavg } from 'node:os'
import { basename } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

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
    simulator: processes.filter(process => ['Tipami', 'CraftDriverUITests-Runner', 'xcodebuild', 'testmanagerd'].includes(process.name)),
    topCpu: workerData?.stalled ? processes.sort((left, right) => right.cpu - left.cpu).slice(0, 8) : undefined,
  }
}

// Spawning ps can itself stall on a busy simulator host, before its timeout
// can run. Keep it off the probe thread and never queue overlapping snapshots.
if (!isMainThread) {
  const sampledAt = Date.now()
  const start = performance.now()
  const processes = await sampleProcesses().catch(() => ({ unavailable: true } as const))
  parentPort!.postMessage({ sampledAt, elapsedMs: Math.round(performance.now() - start), processes })
}
else {
  let due = performance.now()
  let previous: number | undefined
  const installedJourney = Boolean(Bun.env.TIPAMI_IOS_TEST_JOURNEY)
  let lastProcessSampleAt = -Infinity
  let lastStallSampleAt = -Infinity
  let collecting = false
  while (true) {
    const startedAt = Date.now()
    const start = performance.now()
    const schedulingDelayMs = Math.max(0, Math.round(start - due))
    const elapsed = previous === undefined ? null : Math.round(start - previous)
    previous = start
    const [api, storefront] = await Promise.all([probe(targets.api), probe(targets.storefront)])
    console.log(JSON.stringify({ startedAt, intervalMs: elapsed, schedulingDelayMs, oneMinuteLoad: loadavg()[0], api, storefront }))

    const stalled = schedulingDelayMs >= timeoutMs || api.elapsedMs >= timeoutMs || storefront.elapsedMs >= timeoutMs
    // XCTest can wait for app idleness while the API remains responsive.
    // A routine sample must not consume the next stalled-probe snapshot.
    const dueForStall = stalled && start - lastStallSampleAt >= 30_000
    const dueForJourney = installedJourney && start - lastProcessSampleAt >= 30_000
    if (!collecting && (dueForStall || dueForJourney)) {
      if (stalled)
        lastStallSampleAt = start
      lastProcessSampleAt = start
      collecting = true
      const requestedAt = Date.now()
      const unavailable = () => console.log(JSON.stringify({
        probeStartedAt: startedAt, sampledAt: requestedAt, elapsedMs: Date.now() - requestedAt, processes: { unavailable: true },
      }))
      try {
        const worker = new Worker(import.meta.filename, { workerData: { stalled } })
        worker.once('message', snapshot => console.log(JSON.stringify({ probeStartedAt: startedAt, ...snapshot })))
        worker.once('error', unavailable)
        worker.once('exit', () => { collecting = false })
      }
      catch {
        collecting = false
        unavailable()
      }
    }

    due = start + intervalMs
    await Bun.sleep(Math.max(0, due - performance.now()))
  }
}
