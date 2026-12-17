import { expect, test } from 'bun:test'
import { createOfflineCatalogProbe } from '../acceptance/offline-catalog'

test('cold launch needs a real Home response after reconnecting, separate from localized HTTP outages', async () => {
  const probe = createOfflineCatalogProbe()
  const home = new URL('http://localhost/api/businesses?limit=80')
  const request = new Request(home, { headers: { 'accept-language': 'en' } })
  expect(() => probe.verify([])).toThrow()
  probe.beginColdRecovery()
  expect(() => probe.verify([])).toThrow()
  expect(probe.matchingRequest(new URL('http://localhost/api/businesses?limit=20'), request)).toBeUndefined()
  const attempt = probe.matchingRequest(home, request)!
  expect(attempt.unavailable).toBe(false)
  attempt.record(200)
  await probe.finish()
  expect(probe.verify([])[0]).toMatchObject({ coldStart: true, screen: 'home', attempts: [{ expectedStatus: 200 }] })
  expect(() => probe.beginColdRecovery()).toThrow()
  expect(() => probe.verify(['en'])).toThrow()
  probe.begin('en', 'home')
  expect(probe.matchingRequest(home, request)?.unavailable).toBe(true)
})
