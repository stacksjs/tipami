import { expect, test } from 'bun:test'
import { discoveryRequest } from '../../resources/lib/discovery-request'

test('an offline pan hides stale pins and retry loads the new viewport', async () => {
  let offline = false
  let failed = false
  let viewport = 'west'
  let displayedFor = ''
  let pins: string[] = []
  const visible = () => displayedFor === viewport ? pins : []
  const map = discoveryRequest<{ data: string[] }>({ failed(value) { failed = value } }, async url => {
    if (offline)
      throw new TypeError('Network error')
    return Response.json({ data: [url] })
  })
  const pan = (area: string) => map.load(area, () => area === viewport, page => {
    displayedFor = area
    pins = page.data
  })
  await pan(viewport)
  expect(visible()).toEqual(['/api/businesses?west'])
  offline = true
  viewport = 'east'
  await pan(viewport)
  expect(visible()).toEqual([])
  expect(failed).toBe(true)
  offline = false
  await pan(viewport)
  expect(failed).toBe(false)
  expect(visible()).toEqual(['/api/businesses?east'])
})

test('a failed page two from the previous filter cannot replace new results or end their loading state', async () => {
  const before = Promise.withResolvers<Response>()
  const after = Promise.withResolvers<Response>()
  let busy = false
  let failed = false
  const pages: string[] = []
  let filter = 'pizza'
  const paging = discoveryRequest<{ data: string[] }>({
    busy(value) { busy = value },
    failed(value) { failed = value },
  }, async url => url.includes('pizza') ? before.promise : after.promise)
  const next = (q: string) => paging.load('q=' + q + '&offset=60', () => filter === q, page => pages.push(...page.data))
  const old = next(filter)
  filter = 'tacos'
  paging.reset()
  const current = next(filter)
  before.resolve(new Response(null, { status: 503 }))
  await old
  expect(failed).toBe(false)
  expect(busy).toBe(true)
  after.resolve(Response.json({ data: ['tacos'] }))
  await current
  expect(busy).toBe(false)
  expect(pages).toEqual(['tacos'])
})
