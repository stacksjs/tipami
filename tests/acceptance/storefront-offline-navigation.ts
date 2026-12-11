import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const entry = '/de/terms'
const destination = '/de/privacy?offline_retry=fixture'

interface OfflineConnection {
  origin: string
  browserArgs?: string[]
  disconnect: () => void | Promise<void>
  reconnect: () => void
  verifyOfflineRequest?: () => void
  close: () => void | Promise<void>
}

function localConnection(): OfflineConnection {
  const serve = (port = 0) => Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === '/sw.js' || pathname === '/offline/index.html' || pathname === '/offline/browser.html')
        return new Response(Bun.file(`public${pathname}`))
      if (pathname === entry)
        return new Response('<script>navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" })</script>', { headers: { 'Content-Type': 'text/html' } })
      if (pathname === '/de/privacy')
        return new Response('<html lang="de"><title>Datenschutzerklärung</title></html>', { headers: { 'Content-Type': 'text/html' } })
      return new Response('Page not found', { status: 404 })
    },
  })

  let server = serve()
  const port = server.port
  return {
    origin: server.url.origin,
    disconnect: () => server.stop(true),
    reconnect: () => { server = serve(port) },
    close: () => server.stop(true),
  }
}

async function hostedConnection(url: string): Promise<OfflineConnection> {
  const site = new URL(url)
  assert.equal(site.protocol, 'https:', 'The hosted journey requires HTTPS')
  const port = Number(site.port || 443)
  const authority = `${site.hostname}:${port}`
  const sockets = new Set<Duplex>()
  let online = true
  let deniedRequests = 0
  const proxy = createServer((_, response) => response.writeHead(403).end())

  // Keep Chrome's TLS connection end to end and interrupt only this site's transport.
  proxy.on('connect', (request, client, head) => {
    if (request.url !== authority) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    if (!online) {
      deniedRequests++
      client.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    const upstream = connect(port, site.hostname)
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    }
    upstream.once('error', () => client.destroy())
    client.once('error', () => upstream.destroy())
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length)
        upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const address = proxy.address()
  assert(address && typeof address === 'object')

  function disconnectSockets() {
    for (const socket of sockets)
      socket.destroy()
  }

  return {
    origin: site.origin,
    browserArgs: ['--disable-quic', `--proxy-server=http://127.0.0.1:${address.port}`],
    disconnect() {
      online = false
      disconnectSockets()
    },
    reconnect: () => { online = true },
    verifyOfflineRequest: () => assert(deniedRequests > 0, 'Chrome attempted to reconnect to the offline origin'),
    async close() {
      disconnectSockets()
      await new Promise<void>((resolve, reject) => {
        proxy.close(error => error ? reject(error) : resolve())
      })
    },
  }
}

const origin = Bun.argv[2]
const connection = origin ? await hostedConnection(origin) : localConnection()

try {
  const browser = await launch({
    shared: false,
    headless: true,
    startTimeoutMs: 60_000,
    viewport: { width: 320, height: 700, mobile: true },
    args: connection.browserArgs,
  })
  const { cdp } = browser
  try {
    await cdp.send('Page.navigate', { url: connection.origin + entry })
    await waitFor(() => cdp.evaluate('Boolean(navigator.serviceWorker.controller)'), 30_000, { label: 'the storefront service worker controls the page' })

    await connection.disconnect()
    await cdp.send('Page.navigate', { url: connection.origin + destination })
    await waitFor(() => cdp.evaluate('Boolean(document.querySelector(".offline-language[data-default] a.retry"))'), 15_000, { label: 'the worker serves the fallback after a network failure' })
    connection.verifyOfflineRequest?.()
    assert.equal(await cdp.evaluate('location.pathname + location.search'), destination)

    await click(cdp, '.offline-language[data-default] a[href="#de"]')
    await waitFor(() => cdp.evaluate('location.hash === "#de"'))

    connection.reconnect()
    await click(cdp, { selector: '#de a.retry', text: 'Erneut versuchen' })
    const result = await waitFor(() => cdp.evaluate<{ url: string, lang: string, title: string } | null>(`(() => {
      if (document.readyState !== 'complete' || document.querySelector('.offline-language')) return null;
      return { url: location.pathname + location.search, lang: document.documentElement.lang, title: document.title };
    })()`), 20_000, { label: 'Retry reaches the recovered server' })
    assert.equal(result.url, destination)
    assert.equal(result.lang, 'de')
    assert.match(result.title, /Datenschutz/i)
    console.log(`Browser Retry restored the German page and query at ${connection.origin}.`)
  }
  finally {
    await browser.close()
  }
}
finally {
  await connection.close()
}
