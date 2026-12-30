import type { NativeNode, NativeScreenOptions } from '@stacksjs/stx/native/testing'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen as mount, status } from '@stacksjs/stx/native/testing'

/**
 * Compile each Tipami route once per suite. Only the code is shared, so
 * every mount still gets a fresh JS context, storage and Craft bridge.
 */
export function createScreenLoader() {
  const bundles = new Map<string, Promise<string>>()
  return (name: string, minify = false) => {
    const key = minify ? `${name}.min` : name
    let code = bundles.get(key)
    if (!code) {
      code = compileNativeBundle({
        screens: { [name]: `resources/native/${name}.stx` },
        initialScreen: name,
        root: process.cwd(),
        minify,
      }).then(bundle => bundle.code)
      bundles.set(key, code)
    }
    return code
  }
}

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

/** The native host hides a whole subtree when a parent is hidden. */
export function isNativeVisible(screen: ReturnType<typeof mountNativeScreen>, id: string): boolean {
  let node = screen.byTestID(id)
  if (!node)
    return false
  const nodes = screen.all()
  while (node) {
    if (node.style.display === 'none')
      return false
    const child: NativeNode = node
    node = nodes.find(parent => parent.children.includes(child))
  }
  return true
}
