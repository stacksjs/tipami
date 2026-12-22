import { afterEach, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { trackingCodeFrom } from '../../resources/lib/tracking-code'
import { refreshDatabase } from '../support/database'
import { installTemplateDom } from '../support/template-dom'

/** Finding an order by its code, for somebody who opens /track without one. */

const ROOT = process.cwd()
refreshDatabase()
installTemplateDom()
const { cleanup, mount } = await import('@stacksjs/stx/testing')

let fetched: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  cleanup()
  fetched?.mockRestore()
})

test('takes the code, or the link it came in', () => {
  expect(trackingCodeFrom('  abc123 ')).toBe('abc123')
  expect(trackingCodeFrom('https://tipami.org/de/track?code=abc%2D123&x=1#map')).toBe('abc-123')
  expect(trackingCodeFrom('https://tipami.org/track?code=%E0%A4%A')).toBe('%E0%A4%A')
  expect(trackingCodeFrom('https://tipami.org/track')).toBe('')
  expect(trackingCodeFrom('two words')).toBe('')
  expect(trackingCodeFrom('')).toBe('')
})

test('the page without a code asks for one, and asks the server nothing', async () => {
  const calls: string[] = []
  fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    calls.push(String(input instanceof Request ? input.url : input))
    return Response.json({}, { status: 404 })
  }) as unknown as typeof fetch)
  const file = join(ROOT, 'resources/views/track.stx')
  await mount(readFileSync(file, 'utf8'), {
    filePath: file,
    runScripts: true,
    stxOptions: { root: ROOT, componentsDir: join(ROOT, 'resources/components'), partialsDir: join(ROOT, 'resources/partials'), layoutsDir: join(ROOT, 'resources/layouts'), buildMode: 'serve', cache: false },
  } as never)
  const deadline = Date.now() + 4_000
  while (!document.querySelector('[data-testid="tracking-enter-code"]') && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 20))

  const field = document.querySelector('[data-testid="tracking-enter-code"] input')
  expect(field!.getAttribute('aria-describedby')).toBe('tracking-code-hint')
  expect(document.querySelector('label[for="tracking-code"]')!.textContent).toContain('Tracking code')
  expect(calls.some(call => call.includes('/api/orders/track'))).toBe(false)
})
