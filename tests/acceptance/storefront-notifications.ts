import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2]!).origin
assert.equal(new URL(origin).hostname, '127.0.0.1')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 360, height: 740, mobile: true } })
try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      localStorage.setItem('tipami.auth', 'notification-fixture')
      const original = window.fetch.bind(window)
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href)
        if (pathname === '/api/me')
          return Response.json({ data: { user: { id: 1, name: 'Test Buyer' } } })
        if (pathname === '/api/social/notifications') {
          const actor = { handle: 'lee', name: 'Lee', initials: 'L', hue: 15 }
          const base = { actor, at: new Date().toISOString(), unread: false, excerpt: '' }
          return Response.json({ data: { unreadCount: 0, items: [
            { ...base, id: 'answer', kind: 'answer', placeSlug: 'nonna-pia', placeName: 'Nonna Pia' },
            { ...base, id: 'follow', kind: 'follow' },
            { ...base, id: 'private', kind: 'follow', actor: { ...actor, handle: null } },
          ] } })
        }
        return original(resource, options)
      }
    })()`,
  })
  await cdp.send('Page.navigate', { url: origin + '/de/saved' })
  const bell = 'button.header-icon-pill:has(.i-hugeicons-notification-03)'
  await waitFor(() => cdp.evaluate<boolean>(`Boolean(document.querySelector('${bell}')?.getClientRects().length)`), 15_000)
  await click(cdp, { selector: bell })
  const links = '.header-notif-popover li a'
  await waitFor(() => cdp.evaluate<boolean>(`document.querySelectorAll('${links}').length === 3`), 10_000)
  assert.deepEqual(await cdp.evaluate(`Array.from(document.querySelectorAll('${links}'), node => node.pathname)`), [
    '/de/places/nonna-pia', '/de/people/lee', '/de/community',
  ])
  assert.ok(await cdp.evaluate(`document.querySelector('${links}').innerText.includes('Nonna Pia')`))
}
finally {
  await close()
}
