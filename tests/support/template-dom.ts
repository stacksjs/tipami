import { afterAll } from 'bun:test'
import { Window } from 'very-happy-dom'

/**
 * A browser for `mount(template, { runScripts: true })` from
 * `@stacksjs/stx/testing`: one very-happy-dom window, its document and the DOM
 * constructors a page's client side reaches for (`instanceof HTMLImageElement`,
 * `new MouseEvent(...)`), installed on the global object for the file that
 * calls it and taken away again after its last test.
 *
 * Bun's own fetch, URL, Request, streams and the rest stay as they are: a
 * test stubs `fetch` itself, the way the other tests here do.
 */
export function installTemplateDom(url = 'https://tipami.test/'): any {
  const win = new Window({ url }) as any
  const installed = new Map<string, PropertyDescriptor | undefined>()

  function install(key: string, value: unknown): void {
    if (value === undefined || installed.has(key))
      return
    installed.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  for (const key of ['window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage'])
    install(key, key === 'window' ? win : win[key])
  for (const key of ['getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'])
    install(key, typeof win[key] === 'function' ? win[key].bind(win) : undefined)

  // The window's DOM types: every element, node and event class it has, and
  // anything else of its own Bun does not already provide.
  const names = new Set<string>()
  for (let proto = win; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto))
      names.add(key)
  }
  for (const key of names) {
    if (!/^[A-Z]/.test(key) || typeof win[key] !== 'function')
      continue
    const domType = /^(?:HTML|SVG|CSS|DOM)|Element$|Event$|^(?:Node|NodeList|NodeFilter|Document|DocumentFragment|Text|Comment|Range|Selection|Attr|NamedNodeMap)$/.test(key)
    if (domType || !(key in globalThis))
      install(key, win[key])
  }

  afterAll(() => {
    for (const [key, descriptor] of installed) {
      if (descriptor)
        Object.defineProperty(globalThis, key, descriptor)
      else
        delete (globalThis as any)[key]
    }
  })

  return win
}
