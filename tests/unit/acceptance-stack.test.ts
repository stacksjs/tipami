import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * scripts/acceptance-stack.sh starts the servers an acceptance suite needs and
 * must stop all of them. CI used to `kill` the PIDs `&` returned, which are
 * `buddy` wrappers, and the servers they had spawned kept running.
 *
 * The test stands two stubs in for the servers: an HTTP server, and a shell
 * that starts a grandchild, which only a kill of the whole process group
 * reaches.
 */
const script = join(import.meta.dir, '../../scripts/acceptance-stack.sh')
const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

async function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number, output: string }> {
  const child = Bun.spawn(['bash', script, ...args], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, output: stdout + stderr }
}

async function untilGone(pids: number[]): Promise<void> {
  for (let i = 0; i < 50 && pids.some(alive); i++)
    await Bun.sleep(100)
}

describe('scripts/acceptance-stack.sh', () => {
  test('waits for the servers, and stop ends every process they started', async () => {
    const logs = mkdtempSync(join(tmpdir(), 'acceptance-stack-'))
    roots.push(logs)
    const port = 20000 + Math.floor(Math.random() * 20000)
    const env = {
      ACCEPTANCE_STACK_API: `exec ${process.execPath} -e 'Bun.serve({ port: ${port}, fetch: () => new Response("ok") }); setInterval(() => {}, 1000)'`,
      ACCEPTANCE_STACK_WEB: `sleep 600 & echo $! > ${logs}/grandchild.pid; wait`,
    }

    const started = await run(['start', '--logs', logs, '--web', String(port + 1), '--ready', `http://127.0.0.1:${port}/`], env)
    expect(started.output).toContain('ready after')
    expect(started.code).toBe(0)

    const pgid = Number(readFileSync(join(logs, 'stack.pgid'), 'utf8'))
    const grandchild = Number(readFileSync(join(logs, 'grandchild.pid'), 'utf8'))
    expect(alive(pgid)).toBe(true)
    expect(alive(grandchild)).toBe(true)
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)

    expect((await run(['stop', '--logs', logs])).code).toBe(0)
    await untilGone([pgid, grandchild])
    expect(alive(grandchild)).toBe(false)
    expect(alive(pgid)).toBe(false)
    expect(existsSync(join(logs, 'stack.pgid'))).toBe(false)
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
  }, 30_000)

  test('fails with the server logs when a server exits before it is ready', async () => {
    const logs = mkdtempSync(join(tmpdir(), 'acceptance-stack-'))
    roots.push(logs)
    const result = await run(['start', '--logs', logs, '--web', '1', '--ready', 'http://127.0.0.1:9/'], {
      ACCEPTANCE_STACK_API: 'echo "api could not bind"; exit 1',
      ACCEPTANCE_STACK_WEB: 'echo "web could not build"; exit 1',
    })
    expect(result.code).toBe(1)
    expect(result.output).toContain('exited before they were ready')
    expect(result.output).toContain('api could not bind')
    expect(result.output).toContain('web could not build')
    expect(existsSync(join(logs, 'stack.pgid'))).toBe(false)
  }, 30_000)
})
