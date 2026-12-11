import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const entry = '/de/terms'
const destination = '/de/privacy?offline_retry=fixture'
const serve = (port = 0) => Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/sw.js')
      return new Response(Bun.file('public/sw.js'))
    if (pathname === '/offline/index.html' || pathname === '/offline/browser.html')
      return new Response(Bun.file(`public${pathname}`))
    if (pathname === entry)
      return new Response('<script>navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" })</script>', { headers: { 'Content-Type': 'text/html' } })
    if (pathname === '/de/privacy')
      return new Response('<html lang="de"><main id="restored">Datenschutz</main></html>', { headers: { 'Content-Type': 'text/html' } })
    return new Response('Page not found', { status: 404 })
  },
})

let server = serve()
const port = server.port
const origin = server.url.origin

const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 700, mobile: true } })
const { cdp } = browser

try {
  await cdp.send('Page.navigate', { url: origin + entry })
  await waitFor(() => cdp.evaluate('Boolean(navigator.serviceWorker.controller)'), 15_000, { label: 'the storefront service worker controls the page' })

  await server.stop(true)
  await cdp.send('Page.navigate', { url: origin + destination })
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".offline-language[data-default] a.retry"))'), 15_000, { label: 'the worker serves the fallback after a real network failure' })
  assert.equal(await cdp.evaluate('location.pathname + location.search'), destination)

  await click(cdp, '.offline-language[data-default] a[href="#de"]')
  await waitFor(() => cdp.evaluate('location.hash === "#de"'))

  server = serve(port)
  await click(cdp, { selector: '#de a.retry', text: 'Erneut versuchen' })
  const result = await waitFor(() => cdp.evaluate(`(() => {
    if (document.readyState !== 'complete' || document.querySelector('.offline-language')) return null;
    return { url: location.pathname + location.search, lang: document.documentElement.lang, restored: Boolean(document.querySelector('#restored')) };
  })()`), 15_000, { label: 'Retry reaches the recovered server' })
  assert.deepEqual(result, { url: destination, lang: 'de', restored: true })
  console.log('Browser Retry restores the German page and preserves its query string.')
}
finally {
  try { await browser.close() }
  finally { await server.stop(true) }
}
