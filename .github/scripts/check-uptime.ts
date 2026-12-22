import process from 'node:process'

interface Health { status?: string, services?: Array<{ name: string, status: string }> }

/**
 * What is wrong with a health answer, if anything. The endpoint answers 200
 * while a service it does not need for a page is down, such as the queue that
 * sends mail and pushes, so every service is read, not only the status code.
 */
export function healthProblems(code: number, health: Health | null): string[] {
  if (!health)
    return [`the health check answered ${code} without a report`]
  const failing = (health.services ?? []).filter(service => service.status !== 'healthy').map(service => `${service.name} is ${service.status}`)
  if (failing.length === 0 && (code !== 200 || health.status !== 'ok'))
    failing.push(`the health check answered ${code} with status ${health.status ?? 'missing'}`)
  return failing
}

/** Ask the site once: its health report, then a page a customer opens. */
export async function checkSite(origin: string, request: typeof fetch = fetch): Promise<string[]> {
  const ask = (path: string) => request(new URL(path, origin), { signal: AbortSignal.timeout(20_000) })
  try {
    const health = await ask('/api/health')
    const problems = healthProblems(health.status, await health.json().catch(() => null) as Health | null)
    const page = await ask('/discover')
    if (!page.ok || !(await page.text()).includes('name="stx-build"'))
      problems.push(`/discover answered ${page.status} without a Tipami page`)
    return problems
  }
  catch (error) {
    return [`the site did not answer: ${error instanceof Error ? error.message : String(error)}`]
  }
}

if (import.meta.main) {
  const origin = process.argv[2] ?? 'https://tipami.org'
  let problems: string[] = []
  // A restart during a release takes seconds; only a problem that stays counts.
  for (let attempt = 1; attempt <= 4; attempt++) {
    problems = await checkSite(origin)
    if (problems.length === 0)
      break
    console.log(`Attempt ${attempt}: ${problems.join('; ')}`)
    if (attempt < 4)
      await Bun.sleep(45_000)
  }
  if (problems.length > 0) {
    console.error(`::error::${origin}: ${problems.join('; ')}`)
    process.exitCode = 1
  }
  else {
    console.log(`${origin} is up and every service is healthy.`)
  }
}
