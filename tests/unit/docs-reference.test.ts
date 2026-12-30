import { describe, expect, test } from 'bun:test'
import { DISCOVERY_SORTS } from '../../app/Shared/discovery-filters'
import { Glob } from 'bun'
import { basename, resolve } from 'node:path'

/**
 * The reference pages say what the code does, so the code is what they are
 * checked against. Endpoints, scheduled jobs and models each drifted once.
 */
const root = resolve(import.meta.dir, '../..')
const read = (path: string) => Bun.file(resolve(root, path)).text()
const files = (pattern: string) => [...new Glob(pattern).scanSync(root)].sort()

/** A path with its parameter names removed, so `{id}` and `{token}` compare equal. */
const shape = (path: string) => path.split('?')[0]!.replace(/\{[^}]*\}/g, '{}').replace(/\/$/, '')

async function registeredEndpoints(): Promise<Map<string, string>> {
  // `route.health()` in routes/api.ts registers these three.
  const endpoints = new Map(['', '/live', '/ready'].map(path => [`GET /api/health${path}`, `GET /api/health${path}`]))
  for (const file of files('routes/*.ts')) {
    const prefix = file.endsWith('/web.ts') ? '' : '/api'
    for (const [, method, path] of (await read(file)).matchAll(/route\s*\.(get|post|put|patch|delete)\(\s*'([^']+)'/g))
      endpoints.set(`${method!.toUpperCase()} ${shape(prefix + path!)}`, `${method!.toUpperCase()} ${prefix}${path}`)
  }
  return endpoints
}

/** Every endpoint a table row names, with `...` standing for part of the path before it. */
function rowEndpoints(row: string): string[] {
  const named: string[] = []
  let base = ''
  for (const [, methods, path] of (row.split('|')[1] ?? '').matchAll(/`((?:GET|POST|PUT|PATCH|DELETE)(?:\/[A-Z]+)*) ((?:\/|\.\.\.)[^`]*)`/g)) {
    let candidates = [path!]
    if (path!.startsWith('...')) {
      const parts = base.split('/')
      candidates = parts.map((_, index) => parts.slice(0, parts.length - index).join('/') + path!.slice(3))
    }
    else {
      base = path!
    }
    named.push(...methods!.split('/').flatMap(method => candidates.map(candidate => `${method} ${shape(candidate)}`)))
  }
  return named
}

describe('the documentation matches the code', () => {
  test('discovery documents each supported ordering and the two open modes', async () => {
    const rows = (await read('docs/features/discovery-and-reviews.md')).split('\n')
    const sort = rows.find(row => row.startsWith('| `sort` |')) ?? ''
    const names = Array.from(sort.matchAll(/`([a-z_]+)`/g), match => match[1]).slice(1)
    expect(names.sort()).toEqual([...DISCOVERY_SORTS].sort())
    const open = rows.find(row => row.startsWith('| `open_now` |')) ?? ''
    for (const mode of ['confirmed', '1', 'true'])
      expect(open).toContain('`' + mode + '`')
  })

  test('every endpoint the app registers is in the API reference', async () => {
    const documented = new Set((await read('docs/reference/api.md')).split('\n').flatMap(rowEndpoints))
    const endpoints = await registeredEndpoints()
    expect(endpoints.size).toBeGreaterThan(200)
    expect([...endpoints].filter(([key]) => key.includes(' /api') && !documented.has(key)).map(([, label]) => label)).toEqual([])
  })

  test('no page names an endpoint the app does not have', async () => {
    const endpoints = await registeredEndpoints()
    const unknown: string[] = []
    for (const file of files('docs/{reference,features,apps,architecture,getting-started}/**/*.md')) {
      for (const [, methods, path] of (await read(file)).matchAll(/`((?:GET|POST|PUT|PATCH|DELETE)(?:\/[A-Z]+)*) (\/api\/[^`\s]+)`/g)) {
        for (const method of methods!.split('/')) {
          if (!endpoints.has(`${method} ${shape(path!)}`))
            unknown.push(`${file}: ${method} ${path}`)
        }
      }
    }
    expect(unknown).toEqual([])
  })

  test('every scheduled job is on both pages that list them', async () => {
    const jobs = [...(await read('app/Scheduler.ts')).matchAll(/\.job\('(\w+)'\)/g)].map(match => match[1]!)
    expect(jobs.length).toBeGreaterThan(5)
    for (const page of ['docs/reference/cli-and-jobs.md', 'docs/reference/deployment-and-env.md']) {
      const text = await read(page)
      expect({ page, missing: jobs.filter(job => !text.includes(`\`${job}\``)) }).toEqual({ page, missing: [] })
    }
  })

  test('every queue worker and job is listed', async () => {
    const page = await read('docs/reference/cli-and-jobs.md')
    expect(files('app/Jobs/*.ts').map(file => basename(file, '.ts')).filter(job => !page.includes(`\`${job}\``))).toEqual([])
  })

  test('every model is in the data model page', async () => {
    const page = await read('docs/architecture/data-model-and-ledger.md')
    expect(files('app/Models/*.ts').map(file => basename(file, '.ts')).filter(model => !page.includes(`\`${model}\``))).toEqual([])
  })

  test('the webhook setup names every event its handler acts on', async () => {
    const page = await read('docs/reference/deployment-and-env.md')
    for (const [secret, handler] of [
      ['STRIPE_ORDER_WEBHOOK_SECRET', 'app/Actions/Payment/order-webhook.ts'],
      ['STRIPE_CSA_WEBHOOK_SECRET', 'app/Actions/Csa/billing.ts'],
      ['STRIPE_DINE_WEBHOOK_SECRET', 'app/Actions/Dine/billing.ts'],
    ] as const) {
      const row = page.split('\n').find(line => line.startsWith(`| \`${secret}\``)) ?? ''
      const events = [...new Set([...(await read(handler)).matchAll(/'((?:payment_intent|charge|refund|invoice|checkout\.session|customer\.subscription)\.[a-z_.]+)'/g)].map(match => match[1]!))]
      expect(events.length).toBeGreaterThan(2)
      expect({ secret, missing: events.filter(event => !row.includes(`\`${event}\``)) }).toEqual({ secret, missing: [] })
    }
  })
})
