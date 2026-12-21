import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('iOS timing records a stalled probe immediately and collects process evidence separately', async () => {
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 401 }) })
  const stalled = Promise.withResolvers<void>()
  let requests = 0
  const storefront = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch() {
      if (++requests === 1)
        await stalled.promise
      return new Response(null, { status: 401 })
    },
  })
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../acceptance/ios-server-timing.ts')], {
    env: { ...process.env, APP_URL: storefront.url.href, PORT_API: String(api.port) },
    stdout: 'pipe',
    signal: AbortSignal.timeout(12_000),
  })
  try {
    let output = ''
    for await (const chunk of child.stdout) {
      output += new TextDecoder().decode(chunk)
      if (output.split('\n').length >= 4 && output.includes('"processes"'))
        break
    }
    const rows = output.split('\n').slice(0, -1).map(line => JSON.parse(line))
    expect(rows[0]).toMatchObject({ api: { status: 401 }, storefront: { failure: 'deadline' }, intervalMs: null })
    expect(rows[0]).not.toHaveProperty('processes')
    const snapshot = rows.find(row => row.processes)
    expect(snapshot.sampledAt).toBeGreaterThanOrEqual(rows[0].startedAt)
    expect(snapshot.probeStartedAt).toBe(rows[0].startedAt)
    expect(snapshot.elapsedMs).toBeGreaterThanOrEqual(0)
    if (!snapshot.processes.unavailable)
      expect(snapshot.processes.topCpu).toBeArray()
    const next = rows.filter(row => row.api)[1]
    expect(next.intervalMs).toBeGreaterThan(0)
    expect(next.storefront.status).toBe(401)
  }
  finally {
    stalled.resolve()
    child.kill()
    await child.exited
    api.stop(true)
    storefront.stop(true)
  }
}, 15_000)

test('a busy iOS driver can stall while both HTTP probes stay healthy', async () => {
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 401 }) })
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../acceptance/ios-server-timing.ts')], {
    env: { ...process.env, APP_URL: api.url.href, PORT_API: String(api.port), TIPAMI_IOS_TEST_JOURNEY: 'community' },
    stdout: 'pipe',
    signal: AbortSignal.timeout(8_000),
  })
  try {
    let output = ''
    for await (const chunk of child.stdout) {
      output += new TextDecoder().decode(chunk)
      if (output.includes('"processes"'))
        break
    }
    const rows = output.trim().split('\n').map(line => JSON.parse(line))
    expect(rows[0]).toMatchObject({ api: { status: 401 }, storefront: { status: 401 } })
    const snapshot = rows.find(row => row.processes)
    expect(snapshot?.processes.simulator).toBeArray()
    expect(snapshot.processes).not.toHaveProperty('topCpu')
  }
  finally {
    child.kill()
    await child.exited
    api.stop(true)
  }
}, 12_000)
