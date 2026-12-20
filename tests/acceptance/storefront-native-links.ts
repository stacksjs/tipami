import { strict as assert } from 'node:assert'
import { launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2]!).origin
assert.equal(new URL(origin).hostname, '127.0.0.1')

for (const race of [true, false]) {
  const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 360, height: 740, mobile: true } })
  const track = '/track?code=abc123def456abc123def456&tip=1'
  const account = '/account?from=app'
  const landed = (path: string) => waitFor(() => cdp.evaluate<boolean>(`
    location.pathname + location.search === ${JSON.stringify(path)}
    && document.readyState === 'complete' && typeof window.receiveLink === 'function'
  `), 15_000, { label: 'native link opens ' + path })

  try {
    // Only the phone is simulated. The storefront loads its actual bridge on each page.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const initial = { url: 'tipami://account?from=app', initial: true }
        const visits = JSON.parse(sessionStorage.getItem('visits') || '[]')
        visits.push(location.pathname)
        sessionStorage.setItem('visits', JSON.stringify(visits))
        window.craft = {
          platform: 'android',
          deepLinks: {
            getInitialURL() {
              if (${race} && visits.length === 1)
                return new Promise(resolve => { window.finishLaunch = () => resolve(initial) })
              return Promise.resolve(initial)
            },
            onLink(callback) {
              window.receiveLink = callback
              callback(initial)
              if (visits.length === 1)
                callback({ url: 'https://elsewhere.invalid/discover' })
              return () => { delete window.receiveLink }
            },
          },
        }
      })()`,
    })
    await cdp.send('Page.navigate', { url: origin + '/' })
    if (race) {
      await waitFor(() => cdp.evaluate<boolean>('typeof window.finishLaunch === "function"'), 15_000, { label: 'launch link pending' })
      assert.equal(await cdp.evaluate('typeof window.receiveLink'), 'function', 'listen for payment returns while launch is pending')
    }
    else {
      await landed(account)
      await waitFor(() => cdp.evaluate<boolean>(`Boolean(document.querySelector('main input[type=email]')?.getClientRects().length)`), 15_000, { label: 'account sign in' })
    }

    await cdp.evaluate(`(() => {
      const url = location.origin + '${track}'
      window.receiveLink(${race} ? { url } : url)
      window.finishLaunch?.()
    })()`)
    await landed(track)
    await waitFor(() => cdp.evaluate<boolean>(`Boolean(document.querySelector('main .storefront-empty[role=status]')?.getClientRects().length)`), 15_000, { label: 'tracking reports the unknown order' })
    assert.deepEqual(await cdp.evaluate("JSON.parse(sessionStorage.getItem('visits'))"), race ? ['/', '/track'] : ['/', '/account', '/track'])
  }
  finally {
    await close()
  }
}
