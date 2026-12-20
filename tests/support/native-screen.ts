import type { NativeScreenOptions } from '@stacksjs/stx/native/testing'
import { mountNativeScreen as mount, status } from '@stacksjs/stx/native/testing'

/** Supply the same double-submit cookie as Tipami's API to screens with a fixture backend. */
export function mountNativeScreen(code: string, name: string, options: NativeScreenOptions = {}) {
  const token = crypto.randomUUID().replaceAll('-', '')
  return mount(code, name, {
    ...options,
    api(path, init) {
      if (path === '/api/csrf' && (init.method ?? 'GET') === 'GET')
        return status(204, null, { 'Set-Cookie': `X-CSRF-Token=${token}; Path=/; SameSite=Lax` })
      return options.api?.(path, init)
    },
  })
}
