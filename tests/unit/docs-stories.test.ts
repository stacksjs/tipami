import type { BrowserStoryContext } from '@stacksjs/docs/story-drivers'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import screenshotConfig from '../../config/screenshots'
import storyConfig from '../../config/stories'
import { localPath } from '../../resources/functions/local-path'
import { installTemplateDom } from '../support/template-dom'

installTemplateDom()

interface SimulatedPage {
  heading?: string
  accountLink?: string
  links?: string[]
  hasForm?: boolean
}

function createFakeStoryView(pages: Record<string, SimulatedPage>) {
  const visited: string[] = []
  const clicked: string[] = []
  const locationState = { pathname: '/', search: '', href: 'http://localhost:3000/' }

  function render(path: string) {
    const parsed = new URL(path, 'http://localhost:3000')
    locationState.pathname = parsed.pathname
    locationState.search = parsed.search
    locationState.href = parsed.href
    document.documentElement.lang = parsed.pathname === '/de' || parsed.pathname.startsWith('/de/') ? 'de' : 'en'

    const spec = pages[parsed.pathname] ?? {}
    const linksHtml = (spec.links ?? [])
      .map(href => `<a href="${localPath(href)}">${href}</a>`)
      .join('')
    const formHtml = spec.hasForm
      ? '<form><input type="email"><input type="password"><button type="submit">Sign in</button></form>'
      : ''

    document.body.innerHTML = [
      `<header><a id="account-link">${spec.accountLink ?? ''}</a></header>`,
      `<main><h1>${spec.heading ?? ''}</h1>${formHtml}${linksHtml}</main>`,
    ].join('')
  }

  const cdp = {
    inFlight: new Map(),
    foregroundInFlight: new Map(),
    lastNetworkActivity: 0,
    on: () => () => {},
    async evaluate<T>(expression: string): Promise<T> {
      return runInNewContext(`(${expression})`, {
        document,
        location: locationState,
        URLSearchParams,
      }) as T
    },
  }

  const view = {
    cdp,
    async goto(path: string) {
      visited.push(path)
      render(path)
    },
    async type() {},
    async click(selector: string) {
      clicked.push(selector)
      const el = document.querySelector(selector)
      if (!el)
        throw new Error(`Story click target ${selector} matched nothing`)
      const href = el.getAttribute('href')
      if (href) {
        visited.push(href)
        render(href)
      }
    },
    async expectText(selector: string, text: string) {
      const actual = document.querySelector(selector)?.textContent ?? ''
      if (!actual.includes(text))
        throw new Error(`Expected ${selector} to include ${text}, got ${actual}`)
    },
  } as unknown as BrowserStoryContext

  return { view, visited, clicked, locationState }
}

function storyById(id: string) {
  const found = storyConfig.stories.find(story => story.id === id)
  if (!found)
    throw new Error(`Story not found: ${id}`)
  return found
}

function sceneById(storyId: string, sceneId: string) {
  const found = storyById(storyId).scenes.find(scene => scene.id === sceneId)
  if (!found)
    throw new Error(`Scene not found: ${storyId}/${sceneId}`)
  return found
}

describe('docs browser stories keep German operator and courier navigation under /de', () => {
  afterEach(() => {
    document.documentElement.lang = ''
    document.body.innerHTML = ''
  })

  test('restaurant-de follows /de account and menu-options links and stays in German', async () => {
    const slug = 'zur-schwebenden-laterne'
    const { view, clicked, locationState } = createFakeStoryView({
      '/de/account': {
        heading: 'Sabine Wirtz',
        accountLink: 'Sabine',
        hasForm: true,
        links: [
          `/kitchen?business=${slug}`,
          `/manage?business=${slug}`,
          `/codes/${slug}`,
          '/earnings?party=business:1',
        ],
      },
      '/de/kitchen': { heading: 'Kueche' },
      '/de/manage': {
        heading: 'Menue',
        links: [`/menu-options?business=${slug}&item=42`],
      },
      '/de/menu-options': { heading: 'Optionen' },
      [`/de/codes/${slug}`]: { heading: 'Tischcodes' },
      '/de/earnings': { heading: 'Einnahmen' },
    })

    await sceneById('restaurant-de', 'kitchen').run(view)
    expect(locationState.pathname).toBe('/de/kitchen')

    await sceneById('restaurant-de', 'manage').run(view)
    expect(locationState.pathname).toBe('/de/manage')

    await sceneById('restaurant-de', 'menu-options').run(view)
    expect(locationState.pathname).toBe('/de/menu-options')

    await sceneById('restaurant-de', 'codes').run(view)
    expect(locationState.pathname).toBe(`/de/codes/${slug}`)

    await sceneById('restaurant-de', 'earnings').run(view)
    expect(locationState.pathname).toBe('/de/earnings')

    expect(clicked).toEqual([
      `main a[href^="/de/kitchen?business=${slug}"]`,
      `main a[href^="/de/manage?business=${slug}"]`,
      `main a[href="/de/menu-options?business=${slug}&item=42"]`,
      `main a[href^="/de/codes/${slug}"]`,
      'main a[href^="/de/earnings"]',
    ])
  })

  test('farm-de verifies /de/kitchen without table codes and follows /de operator links', async () => {
    const sleepSpy = spyOn(Bun, 'sleep').mockResolvedValue(undefined)
    try {
      const slug = 'hofladen-berkelaue'
      const { view, clicked, locationState } = createFakeStoryView({
        '/de/account': {
          heading: 'Jost Wiggering',
          accountLink: 'Jost',
          hasForm: true,
          links: [
            `/kitchen?business=${slug}`,
            `/manage?business=${slug}`,
            '/earnings?party=business:2',
          ],
        },
        '/de/kitchen': { heading: 'Bestellungen' },
        '/de/manage': { heading: 'Hof' },
        '/de/earnings': { heading: 'Einnahmen' },
      })

      await sceneById('farm-de', 'account').run(view)
      await sceneById('farm-de', 'kitchen').run(view)
      expect(locationState.pathname).toBe('/de/kitchen')
      await sceneById('farm-de', 'manage').run(view)
      expect(locationState.pathname).toBe('/de/manage')
      await sceneById('farm-de', 'earnings').run(view)
      expect(locationState.pathname).toBe('/de/earnings')

      expect(clicked).toEqual([
        'main form button[type=submit]',
        `main a[href^="/de/kitchen?business=${slug}"]`,
        `main a[href^="/de/manage?business=${slug}"]`,
        'main a[href^="/de/earnings"]',
      ])
    }
    finally {
      sleepSpy.mockRestore()
    }
  })

  test('courier-de follows /de courier console and earnings links', async () => {
    const { view, clicked, locationState } = createFakeStoryView({
      '/de/account': {
        heading: 'Mara Stein',
        accountLink: 'Mara',
        hasForm: true,
        links: ['/courier?courier=2', '/earnings?party=courier:2'],
      },
      '/de/courier': { heading: 'Kurier' },
      '/de/earnings': { heading: 'Einnahmen' },
    })

    await sceneById('courier-de', 'console').run(view)
    expect(locationState.pathname).toBe('/de/courier')

    await sceneById('courier-de', 'earnings').run(view)
    expect(locationState.pathname).toBe('/de/earnings')

    expect(clicked).toEqual([
      'main a[href^="/de/courier"]',
      'main a[href^="/de/earnings"]',
    ])
  })

  test('English restaurant story keeps unprefixed operator links', async () => {
    const slug = 'nonna-pia'
    const { view, clicked, locationState } = createFakeStoryView({
      '/account': {
        heading: 'Pia Marchetti',
        accountLink: 'Pia',
        hasForm: true,
        links: [
          `/kitchen?business=${slug}`,
          `/manage?business=${slug}`,
          `/codes/${slug}`,
          '/earnings?party=business:3',
        ],
      },
      '/kitchen': { heading: 'Kitchen' },
      '/manage': {
        heading: 'Manage',
        links: [`/menu-options?business=${slug}&item=7`],
      },
      '/menu-options': { heading: 'Options' },
      [`/codes/${slug}`]: { heading: 'Codes' },
      '/earnings': { heading: 'Earnings' },
    })

    await sceneById('restaurant', 'kitchen').run(view)
    await sceneById('restaurant', 'manage').run(view)
    await sceneById('restaurant', 'menu-options').run(view)
    expect(locationState.pathname).toBe('/menu-options')
    expect(clicked).toEqual([
      `main a[href^="/kitchen?business=${slug}"]`,
      `main a[href^="/manage?business=${slug}"]`,
      `main a[href="/menu-options?business=${slug}&item=7"]`,
    ])
  })
})

describe('docs screenshot config routes', () => {
  test('password-change uses an authenticated customer profile instead of redirecting as guest', async () => {
    const pages = await Promise.resolve(typeof screenshotConfig.pages === 'function' ? screenshotConfig.pages() : screenshotConfig.pages)
    const entry = pages.find(page => page.id === 'password-change')
    expect(entry).toBeDefined()
    expect(entry?.profiles).toEqual(['customer'])
    expect(entry?.waitFor).toBe('main form')
  })

  test('authenticated screenshot profiles set the HttpOnly auth-token cookie and signed-in marker', async () => {
    const cdpCalls: Array<{ method: string, params?: Record<string, unknown> }> = []
    const evaluated: string[] = []
    const navigated: string[] = []
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/csrf')) {
        return new Response(null, {
          status: 204,
          headers: { 'set-cookie': 'X-CSRF-Token=fixture-csrf; Path=/' },
        })
      }
      if (url.endsWith('/login')) {
        return Response.json({ access_token: 'fixture-customer-token' })
      }
      throw new Error(`Unexpected fetch in screenshot profile test: ${url}`)
    })

    try {
      const order: string[] = []
      const fakeView = {
        async cdp(method: string, params?: Record<string, unknown>) {
          order.push(`cdp:${method}`)
          cdpCalls.push({ method, params })
        },
        async navigate(url: string) {
          order.push('navigate')
          navigated.push(url)
        },
        async evaluate(code: string) {
          evaluated.push(code)
        },
      }
      await screenshotConfig.profiles?.customer?.prepare?.({
        view: fakeView as never,
        baseUrl: screenshotConfig.baseUrl,
        profile: 'customer',
        viewport: { name: 'desktop', width: 1280, height: 800 },
        page: { id: 'password-change', title: 'Change password', path: '/password/change', description: '', waitFor: 'main form' },
      })

      expect(order.indexOf('navigate')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('cdp:Network.setCookie')).toBeGreaterThan(order.indexOf('navigate'))

      expect(cdpCalls).toContainEqual({
        method: 'Network.setCookie',
        params: {
          name: 'auth-token',
          value: 'fixture-customer-token',
          url: screenshotConfig.baseUrl,
          path: '/',
          httpOnly: true,
          sameSite: 'Lax',
        },
      })
      expect(navigated.some(url => url.endsWith('/privacy'))).toBe(true)
      expect(evaluated).toContain("localStorage.setItem('tipami.auth', \"signed-in:customer\")")
    }
    finally {
      fetchSpy.mockRestore()
    }
  })
})
