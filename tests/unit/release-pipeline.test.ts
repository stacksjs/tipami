import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { defaultsProblem } from '../../.github/scripts/check-framework-defaults'
import { backupEnv } from '../../.github/scripts/write-backup-env'
import { checkSite, healthProblems } from '../../.github/scripts/check-uptime'

/** What stands between a commit and customers, and what notices when they are cut off. */

interface Step { 'name'?: string, 'id'?: string, 'if'?: string, 'run'?: string }
interface Job { 'needs'?: string[], 'if'?: string, 'steps': Step[], 'permissions'?: Record<string, string>, 'strategy'?: { matrix: { suite?: string[] } } }
function workflow(name: string) {
  return Bun.YAML.parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8')) as { on: Record<string, unknown> | string[], jobs: Record<string, Job> }
}

describe('deploying', () => {
  const steps = workflow('deploy').jobs.deploy!.steps
  const at = (name: string) => steps.findIndex(step => step.name === name)

  test('a release that fails a critical check is rolled back, and no other check stands in between', () => {
    const rollback = at('Roll back what this deploy made live')
    expect(steps[rollback]!.if).toBe(`failure() && (steps.deploy.outcome == 'failure' || steps.deploy.outcome == 'success')`)
    expect(steps.slice(steps.findIndex(step => step.id === 'deploy') + 1, rollback).map(step => step.name)).toEqual([
      'Verify the deploy is live',
      'Verify the hosted Stripe sandbox',
      'Verify hosted order settlement webhooks',
      'Verify hosted farm-share billing',
      'Verify hosted dine-in billing',
      'Verify the hosted dashboard',
    ])
    expect(at('Verify storefront sharing in Chromium')).toBeGreaterThan(rollback)
    // The demo farm's login is public, so what it can edit must not decide a rollback.
    expect(at('Verify hosted farm-share plans')).toBeGreaterThan(rollback)
    expect(steps.slice(0, rollback).map(step => step.run ?? '').join('\n')).not.toContain('/api/csa/cardoon-farm')
  })

  test('sends backup settings to the server, and stops on half of them', () => {
    const aws = { BACKUP_AWS_ACCESS_KEY_ID: 'id', BACKUP_AWS_SECRET_ACCESS_KEY: 'secret' }
    expect(backupEnv({})).toBe('')
    expect(backupEnv({ TIPAMI_PERSONAL_DATA_RETENTION_DAYS: '365' })).toBe('TIPAMI_PERSONAL_DATA_RETENTION_DAYS=365\n')
    expect(backupEnv({ DB_BACKUP_DESTINATION: 's3://bucket/tipami', DB_BACKUP_KEY: 'key', ...aws }))
      .toBe('DB_BACKUP_DESTINATION=s3://bucket/tipami\nDB_BACKUP_KEY=key\nAWS_ACCESS_KEY_ID=id\nAWS_SECRET_ACCESS_KEY=secret\nAWS_REGION=us-east-1\n')
    expect(() => backupEnv({ DB_BACKUP_DESTINATION: 's3://bucket/tipami', ...aws })).toThrow('without DB_BACKUP_KEY')
    expect(() => backupEnv({ DB_BACKUP_DESTINATION: '/somewhere', DB_BACKUP_KEY: 'key', ...aws })).toThrow('s3://')
  })

  test('offers no environment that is not configured', () => {
    const source = readFileSync('.github/workflows/deploy.yml', 'utf8')
    expect(source).not.toMatch(/--staging|--dev\b|inputs\.environment/)
  })

  test('a hosted check that fails after the rollback hides none of the others', () => {
    const steps = workflow('deploy').jobs.deploy!.steps
    const release = steps.findIndex(step => step.id === 'release')
    expect(release).toBeGreaterThan(steps.findIndex(step => step.name === 'Roll back what this deploy made live'))
    const checks = steps.slice(release + 1)
    expect(checks.length).toBeGreaterThan(15)
    for (const step of checks)
      expect(step.if).toStartWith("${{ !cancelled() && steps.release.outputs.live == 'true'")
  })

  test('waits for the browser journeys, which run beside the unit suite', () => {
    const { jobs } = workflow('ci')
    expect(jobs.deploy!.needs).toEqual(['lint', 'typecheck', 'test', 'journeys'])
    expect(jobs.journeys!.needs).toBeUndefined()
    expect(jobs.test!.steps.some(step => step.run?.includes('tests/acceptance'))).toBe(false)
    const journeys = jobs.journeys!.steps.filter(step => step.run?.includes('tests/acceptance'))
    expect(journeys).toHaveLength(5)
    for (const step of journeys)
      expect(jobs.journeys!.strategy!.matrix.suite!.map(suite => `matrix.suite == '${suite}'`)).toContain(step.if!)
  })
})

test('the labeler uses a trigger GitHub starts on public repositories', () => {
  const { on, jobs } = workflow('labeler')
  expect(on).toEqual(['pull_request'])
  expect(jobs.triage!.permissions).toMatchObject({ 'pull-requests': 'write' })
  expect(jobs.triage!.if).toContain('head.repo.full_name == github.repository')
})

test('framework defaults from another version are named with the way out', () => {
  expect(defaultsProblem('0.75.888', '0.75.888')).toBeNull()
  expect(defaultsProblem('0.75.880', '0.75.888')).toContain('0.75.880')
  expect(defaultsProblem('0.75.880', '0.75.888')).toContain('./buddy upgrade')
  expect(defaultsProblem(undefined, '0.75.888')).toContain('no version')
  expect(defaultsProblem('0.75.888', undefined)).toContain('bun install')
})

describe('the uptime check', () => {
  const service = (name: string, status: string) => ({ name, status })
  const site = (health: Response | Error, page = new Response('<meta name="stx-build" content="1">')) => ((url: URL) => {
    const answer = url.pathname === '/api/health' ? health : page
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
  }) as unknown as typeof fetch

  test('reports a failing service even though the health check answers 200', () => {
    expect(healthProblems(200, { status: 'ok', services: [service('database', 'healthy'), service('queue', 'unhealthy')] })).toEqual(['queue is unhealthy'])
    expect(healthProblems(200, { status: 'ok', services: [service('database', 'healthy')] })).toEqual([])
    expect(healthProblems(503, { status: 'error' })).toEqual(['the health check answered 503 with status error'])
    expect(healthProblems(502, null)).toEqual(['the health check answered 502 without a report'])
  })

  test('also opens a page, and reports a site that does not answer', async () => {
    const healthy = () => Response.json({ status: 'ok', services: [service('database', 'healthy')] })
    expect(await checkSite('https://tipami.test', site(healthy()))).toEqual([])
    expect(await checkSite('https://tipami.test', site(healthy(), new Response('Bad gateway', { status: 502 })))).toEqual(['/discover answered 502 without a Tipami page'])
    expect(await checkSite('https://tipami.test', site(new Error('connect refused')))).toEqual(['the site did not answer: connect refused'])
  })
})
