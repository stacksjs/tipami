import type { Mock } from 'bun:test'
import { afterAll, afterEach, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { forgetMe } from '../../resources/functions/session'
import { installTemplateDom } from './template-dom'

/**
 * A page or a component in a browser, with its requests answered by the test.
 *
 * `answers` stubs `fetch` and hands back the list of what was asked, `page`
 * and `render` mount a view or a snippet with its client script running, and
 * `press`, `type` and `until` do what a person would.
 */
export type Answer = (url: string, init?: RequestInit) => Response | undefined | Promise<Response>

export async function templatePage(url = 'https://tipami.test/') {
  const ROOT = process.cwd()
  installTemplateDom(url)
  const { cleanup, mount } = await import('@stacksjs/stx/testing')
  const stxOptions = {
    root: ROOT,
    componentsDir: join(ROOT, 'resources/components'),
    partialsDir: join(ROOT, 'resources/partials'),
    layoutsDir: join(ROOT, 'resources/layouts'),
    buildMode: 'serve',
    cache: false,
  }

  // The page's own events go to its window; Bun's global one only takes Bun's events.
  const dispatched = spyOn(globalThis, 'dispatchEvent').mockImplementation(event => window.dispatchEvent(event))
  const toasts: string[] = []
  const heard = (event: Event) => toasts.push(String((event as CustomEvent).detail?.message ?? ''))
  window.addEventListener('tipami:toast', heard)

  let fetched: Mock<any> | undefined
  afterEach(() => {
    cleanup()
    // The router reads the next page's payload when it navigates; a second mount has no router.
    delete (window as any).__STX_CLIENT_PAYLOAD__
    fetched?.mockRestore()
    localStorage.clear()
    toasts.length = 0
    forgetMe()
  })
  afterAll(() => {
    dispatched.mockRestore()
  })

  const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))

  /** Whether an element can be seen, rather than sitting in a hidden branch. */
  function visible(node: Element): boolean {
    for (let at: Element | null = node; at; at = at.parentElement) {
      if ((at as HTMLElement).hidden || (at as HTMLElement).style?.display === 'none')
        return false
    }
    return true
  }

  const all = (selector: string) => Array.from(document.querySelectorAll(selector)).filter(visible) as HTMLElement[]
  /** Everything that can be read on the page, without its scripts and hidden payloads. */
  function words(node: Node = document.body): string {
    if (node.nodeType === 3)
      return `${node.textContent ?? ''} `
    const element = node as HTMLElement
    if (element.nodeType !== 1 || /^(?:script|style|template)$/i.test(element.tagName) || element.hidden || element.style?.display === 'none')
      return ''
    return Array.from(node.childNodes).map(words).join('').replace(/\s+/g, ' ')
  }
  /** Whether a person can read this in the elements this selects. */
  const shown = (text: RegExp, selector = 'main p, main a, main h2, p, a, h2, h3, button, span') => all(selector).some(node => text.test(node.textContent ?? ''))

  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 2_500
    while (!condition()) {
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for ${what}. On screen: ${words().slice(0, 1500)}`)
      await settle(20)
    }
  }

  function answers(answer: Answer) {
    document.cookie = 'X-CSRF-Token=test-csrf; path=/'
    fetched?.mockRestore()
    const calls: Array<{ method: string, url: string, body: any }> = []
    fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input)
      calls.push({ method: init?.method ?? 'GET', url: target, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null })
      return await answer(target, init) ?? Response.json({}, { status: 404 })
    }) as unknown as typeof fetch)
    return calls
  }

  async function render(markup: string, name = '_test.stx') {
    return await mount(markup, { filePath: join(ROOT, 'resources/views', name), runScripts: true, stxOptions } as never)
  }

  async function page(name: string, at = `/${name.replace(/\.stx$/, '')}`) {
    window.history.replaceState(null, '', at)
    const file = join(ROOT, 'resources/views', name)
    return await mount(readFileSync(file, 'utf8'), { filePath: file, runScripts: true, stxOptions } as never)
  }

  function button(text: RegExp): HTMLButtonElement {
    const label = (candidate: Element) => (candidate.textContent ?? '').replace(/\s+/g, ' ').trim()
    const found = all('button').find(candidate => text.test(label(candidate)))
    if (!found)
      throw new Error(`No button reads ${text}. Buttons: ${all('button').map(label).join(' | ')}`)
    return found as HTMLButtonElement
  }

  function press(text: RegExp): void {
    const pressed = button(text)
    // A browser submits a `novalidate` form without checking its fields; very-happy-dom checks them all the same.
    if (pressed.type === 'submit' && pressed.form?.noValidate && !pressed.disabled)
      pressed.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    else
      pressed.click()
  }

  function type(field: Element | null | undefined, value: string): void {
    if (!field)
      throw new Error('No such field')
    ;(field as HTMLInputElement).value = value
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }

  /** What `/api/me` answers for somebody signed in. */
  function signedIn(extra: Record<string, unknown> = {}) {
    localStorage.setItem('tipami.auth', 'signed-in:test')
    return { user: { id: 1, name: 'Ada', email: 'ada@example.test' }, roles: [], permissions: [], courier: null, surfaces: [], businesses: [], ...extra }
  }

  const down = () => Response.json({}, { status: 503 })

  return { all, answers, button, down, page, press, render, settle, shown, signedIn, toasts, type, until, visible, words }
}
