import { afterAll, afterEach, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { refreshDatabase } from './database'
import { installTemplateDom } from './template-dom'

/**
 * A page or a component with its client script running, and a server that
 * answers what the test says: for the "what does the reader see when..."
 * tests. Call it once, at the top of a test file.
 */

const ROOT = process.cwd()

const stxOptions = {
  root: ROOT,
  componentsDir: join(ROOT, 'resources/components'),
  partialsDir: join(ROOT, 'resources/partials'),
  layoutsDir: join(ROOT, 'resources/layouts'),
  buildMode: 'serve',
  cache: false,
} as never

type Answer = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined

export async function mountedPages(url = 'https://tipami.test/') {
  const database = refreshDatabase()
  installTemplateDom(url)
  // After the DOM: the testing module reads the document it is given at mount.
  const { cleanup, mount } = await import('@stacksjs/stx/testing')

  // The page's own events go to its window; Bun's global one only takes Bun's events.
  const dispatched = spyOn(globalThis, 'dispatchEvent').mockImplementation(event => window.dispatchEvent(event))
  let fetched: ReturnType<typeof spyOn> | undefined

  afterEach(() => {
    cleanup()
    fetched?.mockRestore()
    localStorage.clear()
    document.documentElement.lang = ''
  })
  afterAll(() => dispatched.mockRestore())

  const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))

  /** Whether an element and everything around it is on screen. */
  function visible(node: Element): boolean {
    for (let at: Element | null = node; at; at = at.parentElement) {
      if ((at as HTMLElement).hidden || (at as HTMLElement).style?.display === 'none')
        return false
    }
    return true
  }

  /** What is on screen, without the dictionaries and scripts a page carries. */
  function words(): string {
    const read = (node: Element): string => Array.from(node.childNodes).map((child) => {
      if (child.nodeType === 3)
        return child.textContent ?? ''
      if (child.nodeType !== 1)
        return ''
      const element = child as HTMLElement
      if (/^(?:SCRIPT|STYLE|TEMPLATE)$/i.test(element.tagName) || element.hidden || element.style?.display === 'none')
        return ''
      return ` ${read(element)} `
    }).join('')
    return read(document.body).replace(/\s+/g, ' ')
  }

  function buttons(text: RegExp): HTMLButtonElement[] {
    return (Array.from(document.querySelectorAll('button')) as HTMLButtonElement[])
      .filter(button => visible(button) && text.test(`${button.textContent ?? ''} ${button.getAttribute('aria-label') ?? ''}`))
  }

  return {
    database,
    settle,
    visible,
    words,
    buttons,

    /** Answer every request from here on; anything unanswered is a 404. Returns what was asked. */
    answers(answer: Answer): string[] {
      document.cookie = 'X-CSRF-Token=test-csrf; path=/'
      fetched?.mockRestore()
      const calls: string[] = []
      fetched = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        calls.push(`${init?.method ?? 'GET'} ${url}`)
        return await answer(url, init) ?? Response.json({}, { status: 404 })
      }) as unknown as typeof fetch)
      return calls
    },

    async signIn(): Promise<void> {
      const session = await import('../../resources/functions/session')
      session.forgetMe()
      localStorage.setItem('tipami.auth', 'signed-in:test')
    },

    async page(name: string, options: Record<string, unknown> = {}) {
      const file = join(ROOT, 'resources/views', name)
      return await mount(readFileSync(file, 'utf8'), { filePath: file, runScripts: true, stxOptions, ...options } as never)
    },

    async render(markup: string, name = '_mounted.stx') {
      return await mount(markup, { filePath: join(ROOT, 'resources/views', name), runScripts: true, stxOptions } as never)
    },

    async until(condition: () => boolean, what: string, timeout = 4_000): Promise<void> {
      const deadline = Date.now() + timeout
      while (!condition()) {
        if (Date.now() > deadline)
          throw new Error(`Timed out waiting for ${what}. On screen: ${words().slice(0, 900)}`)
        await settle(20)
      }
      // A component that has just appeared binds its handlers a moment later.
      await settle()
    },

    press(text: RegExp): void {
      const found = buttons(text)[0]
      if (!found)
        throw new Error(`No button on screen reads ${text}`)
      found.click()
    },
  }
}

/** The answer of a server that is having a bad moment. */
export const down = () => Response.json({}, { status: 503 })

/** 44px on both sides, or 44px tall and as wide as its words. */
export function reachable(button: Element): boolean {
  const classes = button.getAttribute('class') ?? ''
  return /(?:^|\s)!?(?:min-)?h-11(?:\s|$)/.test(classes) && (/(?:^|\s)w-11(?:\s|$)/.test(classes) || (button.textContent ?? '').trim() !== '')
}
