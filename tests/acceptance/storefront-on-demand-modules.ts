import { strict as assert } from 'node:assert'
import { click, launch } from '@stacksjs/testing/browser'
import { holdsFor, waitFor } from './support/wait'

/*
 * The header's notification list and search suggestions are built by modules
 * the page loads the first time they are needed (resources/lib/header-*.ts,
 * imported with `import()` in resources/partials/chrome.stx). stx serves such
 * a module in a registry of its own and records where in
 * `__stxLazyModules`; a module is in `__stxModules` once that file has run.
 *
 * Each trigger gets a fresh page: a page where nobody opens the bell or types
 * a query must never fetch either module, and the one thing done on it is
 * what fetches the module it needs. A place's map works the same way
 * (resources/lib/place-maps.ts).
 */

const origin = new URL(Bun.argv[2]!).origin
assert.equal(new URL(origin).hostname, '127.0.0.1')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 1280, height: 800 } })

const bell = 'button.header-icon-pill:has(.i-hugeicons-notification-03)'
const searchInput = '.storefront-header-input'

/** The lazily served module whose id names `file`, and whether it has been fetched and run. */
interface LazyModule { id: string, src: string, fetched: boolean, registered: boolean }

async function lazyModule(file: string): Promise<LazyModule> {
  return await cdp.evaluate<LazyModule>(`(() => {
    const lazy = globalThis.__stxLazyModules || {}
    const id = Object.keys(lazy).find(key => key.includes(${JSON.stringify(file)})) || ''
    const src = id ? new URL(lazy[id], location.href).href : ''
    return {
      id,
      src,
      fetched: Boolean(src) && performance.getEntriesByType('resource').some(entry => entry.name === src),
      registered: Boolean(id) && globalThis.__stxModules?.[id] !== undefined,
    }
  })()`)
}

async function openPage(): Promise<void> {
  const previous = await cdp.evaluate<number>('performance.timeOrigin')
  await cdp.send('Page.navigate', { url: `${origin}/saved` })
  await waitFor(() => cdp.evaluate<boolean>(`performance.timeOrigin !== ${previous}
    && document.readyState === 'complete'
    && Boolean(document.querySelector('${bell}')?.getClientRects().length)
    && Boolean(document.querySelector('${searchInput}')?.getClientRects().length)`), 15_000, { label: 'the page shows the bell and the header search' })
}

async function assertNotLoaded(file: string, why: string): Promise<void> {
  const module = await lazyModule(file)
  assert.ok(module.id, `${file} is served on its own, not in the page's bundle`)
  await holdsFor(async () => {
    const now = await lazyModule(file)
    return !now.fetched && !now.registered
  }, 1_500, `${file} must not be fetched ${why}`)
}

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      localStorage.setItem('tipami.auth', 'on-demand-fixture')
      const original = window.fetch.bind(window)
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href)
        if (pathname === '/api/me')
          return Response.json({ data: { user: { id: 1, name: 'Test Buyer' } } })
        if (pathname === '/api/social/notifications') {
          const actor = { handle: 'lee', name: 'Lee', initials: 'L', hue: 15 }
          return Response.json({ data: { unreadCount: 1, items: [
            { id: 'follow', kind: 'follow', actor, at: new Date().toISOString(), unread: true, excerpt: '' },
          ] } })
        }
        if (pathname === '/api/search/typeahead')
          return Response.json({ data: { places: [{ name: 'Soup Kitchen', slug: 'soup-kitchen', icon: 'restaurant-01' }], dishes: [], lists: [], tasters: [] } })
        return original(resource, options)
      }
    })()`,
  })

  // The bell: nothing is fetched until the list is opened.
  await openPage()
  await assertNotLoaded('header-notifications', 'before the bell is opened')
  await assertNotLoaded('header-typeahead', 'on a page where nobody searched')
  await click(cdp, { selector: bell })
  await waitFor(() => cdp.evaluate<boolean>(`document.querySelectorAll('.header-notif-popover li a').length === 1`), 10_000, { label: 'the opened bell lists the notification' })
  const notifications = await lazyModule('header-notifications')
  assert.ok(notifications.fetched && notifications.registered, 'opening the bell fetched the notification module')

  // The search: nothing is fetched until a query is typed.
  await openPage()
  await assertNotLoaded('header-typeahead', 'before a query is typed')
  await click(cdp, searchInput)
  await assertNotLoaded('header-typeahead', 'when the search is only focused')
  await cdp.send('Input.insertText', { text: 'Soup' })
  await waitFor(() => cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('#header-search-typeahead .header-typeahead-row')).some(row => row.textContent.trim() === 'Soup Kitchen')`), 10_000, { label: 'the first query shows its suggestions' })
  const typeahead = await lazyModule('header-typeahead')
  assert.ok(typeahead.fetched && typeahead.registered, 'the first query fetched the suggestions module')

  // The map on a place page: a download that fails is said, and tried again on request.
  await cdp.send('Network.enable')
  await cdp.send('Page.navigate', { url: `${origin}/places/nonna-pia` })
  await waitFor(() => cdp.evaluate<boolean>(`document.readyState === 'complete' && Boolean(document.querySelector('#place-map'))`), 15_000, { label: 'the place page is open' })
  const maps = await lazyModule('place-maps')
  assert.ok(maps.id && !maps.fetched, 'the map module waits until the map is near')
  await cdp.send('Network.setBlockedURLs', { urls: [`${maps.src}*`] })
  await cdp.evaluate(`document.querySelector('#place-map').scrollIntoView()`)
  const said = '#place-map + [role=alert]'
  await waitFor(() => cdp.evaluate<boolean>(`Boolean(document.querySelector('${said}')?.getClientRects().length)`), 10_000, { label: 'a map that could not be downloaded says so' })
  await cdp.send('Network.setBlockedURLs', { urls: [] })
  await click(cdp, `${said} button`)
  await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('#place-map').childElementCount > 0 && !document.querySelector('${said}')?.getClientRects().length`), 15_000, { label: 'trying again draws the map' })

  console.log('The header and the map fetch their modules only when they are first needed, and a map that fails can be tried again.')
}
finally {
  await close()
}
