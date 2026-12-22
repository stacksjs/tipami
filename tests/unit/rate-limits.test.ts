import { beforeAll, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import { postCspReport, violationsIn } from '../../app/Actions/Request/csp-report'
import { loadApiRoutes } from '../support/api-routes'
import { refreshDatabase } from '../support/database'

/** Every write route says how often one person may use it. */

refreshDatabase({ auth: true })

/** Answered by a payment provider, which signs what it sends and retries what is refused. */
const SIGNED_BY_PROVIDER = /webhook'/

function writeRoutes(): Array<{ file: string, path: string, source: string }> {
  return [...new Bun.Glob('routes/*.ts').scanSync('.')].flatMap((file) => {
    const statements = require('node:fs').readFileSync(file, 'utf8').split(/^(?=route\.)/m) as string[]
    return statements.flatMap((source) => {
      const found = source.match(/^route\.(?:post|put|patch|delete)\(\s*('[^']+')/)
      return found ? [{ file, path: found[1]!, source }] : []
    })
  })
}

describe('rate limits', () => {
  test('no write route is left without one', () => {
    const routes = writeRoutes()
    expect(routes.length).toBeGreaterThan(150)
    const open = routes.filter(entry => !SIGNED_BY_PROVIDER.test(entry.path) && !/\.(?:rateLimit|throttle)\(|throttle:/.test(entry.source))
    expect(open.map(entry => `${entry.file} ${entry.path}`)).toEqual([])
  })

  beforeAll(loadApiRoutes)

  test('a limit counts per visitor, whatever address the visitor claims to forward for', async () => {
    const ask = async (client: string, forwarded = client) => (await route.handleRequest(new Request('http://localhost/csp-report', {
      method: 'POST',
      headers: { 'content-type': 'application/csp-report', 'cf-connecting-ip': client, 'x-forwarded-for': forwarded },
      body: '{}',
    }))).status
    const answers: number[] = []
    for (let i = 0; i < 31; i++)
      answers.push(await ask('203.0.113.9', `198.51.100.${i}, 203.0.113.9`))
    expect(answers.slice(0, 30)).toEqual(Array.from({ length: 30 }, () => 204))
    expect(answers[30]).toBe(429)
    expect(await ask('203.0.113.10')).toBe(204)
  })
})

describe('page policy reports', () => {
  test('keep the directive and the blocked origin, and never the page address', () => {
    expect(violationsIn({ 'csp-report': {
      'document-uri': 'https://tipami.org/track?code=secret',
      'effective-directive': 'script-src-elem',
      'blocked-uri': 'https://evil.example/a.js?code=secret',
    } })).toEqual([{ directive: 'script-src-elem', blocked: 'https://evil.example' }])
    expect(violationsIn([{ type: 'csp-violation', body: { effectiveDirective: 'script-src', blockedURL: 'inline' } }]))
      .toEqual([{ directive: 'script-src', blocked: 'inline' }])
    expect(violationsIn({ 'csp-report': { 'effective-directive': '<b>\nforged log line' } })).toEqual([])
    for (const junk of [null, 'x', 7, [], [null], {}])
      expect(violationsIn(junk)).toEqual([])
  })

  test('answer 204 to anything, readable or not', async () => {
    for (const body of ['', 'not json', 'x'.repeat(40_000)])
      expect((await postCspReport(new Request('http://localhost/csp-report', { method: 'POST', body }))).status).toBe(204)
  })
})
