import { describe, expect, test } from 'bun:test'
import { resolveNativeRoute } from '../../resources/functions/native-desktop'
import { refreshDatabase } from '../support/database'

/** Native deep links that cannot point the app elsewhere or pollute its query. */

refreshDatabase()

describe('native deep links', () => {
  test('resolveNativeRoute rejects foreign HTTP origins and prototype-polluting query keys', () => {
    expect(resolveNativeRoute('https://evil.example.com/places/foo', 'https://tipami.org/')).toBeNull()
    const valid = resolveNativeRoute('https://tipami.org/places/tacos?__proto__=bad&constructor=bad&day=1', 'https://tipami.org/')
    expect(valid?.screen).toBe('Place')
    expect(valid?.params.day).toBe('1')
    expect(Object.prototype.hasOwnProperty.call(valid?.params ?? {}, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(valid?.params ?? {}, 'constructor')).toBe(false)
  })
})
