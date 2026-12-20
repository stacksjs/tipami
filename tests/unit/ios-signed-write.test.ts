import { expect, test } from 'bun:test'
import { hasSignedWritePair } from '../acceptance/ios-signed-write'

test('installed signed writes need a bearer and one unambiguous matching CSRF cookie and header', () => {
  const token = 'a'.repeat(64)
  const cookie = 'X-CSRF-Token=' + token
  const headers = new Headers({
    Authorization: 'Bearer fixture',
    Cookie: 'other=1; ' + cookie + '; session=fixture',
    'X-CSRF-Token': token,
  })
  expect(hasSignedWritePair(headers)).toBe(true)
  for (const missing of ['Authorization', 'Cookie', 'X-CSRF-Token']) {
    const incomplete = new Headers(headers)
    incomplete.delete(missing)
    expect(hasSignedWritePair(incomplete)).toBe(false)
  }
  for (const invalid of ['prefix-' + cookie, cookie + 'b', cookie + '; X-CSRF-Token=other']) {
    headers.set('Cookie', invalid)
    expect(hasSignedWritePair(headers)).toBe(false)
  }
})
