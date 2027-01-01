import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { blocksDemoCrawlers, hasDemoRobotsMeta } from '../../app/Shared/demo-crawling'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const width = 320
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width, height: 568, mobile: true } })
const { cdp } = browser

try {
  const robots = await fetch(origin + '/robots.txt', { signal: AbortSignal.timeout(15_000) })
  assert.equal(robots.status, 200)
  assert.ok(blocksDemoCrawlers(await robots.text()), 'the demo blocks crawlers on every path')

  for (const path of ['/de/terms', '/nl/privacy', '/de/data-sources', '/data-sources', '/t', '/t/missing-shell-fixture']) {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(15_000) })
    assert.ok(response.ok, `${path} serves its document`)
    const html = await response.text()
    assert.ok(await hasDemoRobotsMeta(html), `${path} includes active noindex and nofollow directives`)
    const counts = { html: 0, head: 0, body: 0 }
    const rewriter = new HTMLRewriter()
    for (const tag of ['html', 'head', 'body'] as const) {
      rewriter.on(tag, { element() { counts[tag]++ } })
    }
    await rewriter.transform(new Response(html)).text()
    assert.deepEqual(counts, { html: 1, head: 1, body: 1 }, `${path} has one document shell`)
    assert.equal(Array.from(html.matchAll(/<!doctype html>/gi)).length, 1, `${path} has one doctype`)
    assert.doesNotMatch(html, /^\s*@nolayout\s*$/m, `${path} hides the template directive`)
  }

  for (const [locale, path, theme, close, noticeText, dismissNotice] of [
    ['en', '/', 'Dark', 'Close', 'Orders are simulated.', 'Dismiss demo notice'],
    ['de', '/de', 'Dunkel', 'Schließen', 'Bestellungen sind simuliert.', 'Demo-Hinweis schließen'],
    ['nl', '/nl', 'Donker', 'Sluiten', 'Bestellingen zijn gesimuleerd.', 'Demomelding sluiten'],
  ] as const) {
    await cdp.send('Page.navigate', { url: origin + path })
    const layout = await waitFor(() => cdp.evaluate<{
      viewport: number
      document: number
      controls: { left: number, right: number, top: number, bottom: number, width: number, height: number, clipped: boolean, visible: boolean }[]
    } | null>(`(() => {
      const root = document.documentElement;
      const filters = document.querySelector('#dine-out-showcase select')?.closest('label')?.parentElement;
      if (root?.lang !== ${JSON.stringify(locale)} || !filters || document.readyState !== 'complete' || document.fonts.status !== 'loaded')
        return null;
      return {
        viewport: root.clientWidth,
        document: root.scrollWidth,
        controls: Array.from(filters.querySelectorAll(':scope > button[aria-expanded], :scope > label:has(select)'), control => ({
          ...control.getBoundingClientRect().toJSON(),
          clipped: control.scrollWidth > control.clientWidth || control.scrollHeight > control.clientHeight,
          visible: control.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        })),
      };
    })()`), 20_000, { label: `${locale} storefront and Dine out filters` })
    const notice = await cdp.evaluate<{ text: string, label: string, width: number, height: number }>(`(() => {
      const region = document.querySelector('[data-demo-notice]');
      const button = region.querySelector('button');
      const { width, height } = button.getBoundingClientRect();
      return { text: region.innerText, label: button.getAttribute('aria-label'), width, height };
    })()`)
    assert.ok(notice.text.includes(noticeText), `${locale} explains that orders are simulated`)
    assert.equal(notice.label, dismissNotice)
    assert.ok(notice.width >= 44 && notice.height >= 44, 'the dismiss button has a full touch target')
    assert.equal(layout.viewport, width, `${locale} storefront uses the phone viewport`)
    assert.equal(layout.document, width, `${locale} storefront fits the phone viewport`)
    assert.equal(layout.controls.length, 3, `${locale} offers party, sort and cuisine controls`)
    const rows = new Set(layout.controls.map(control => Math.round(control.top)))
    assert.ok(rows.size > 1, `${locale} filters wrap onto separate lines`)
    for (const [index, box] of layout.controls.entries()) {
      assert.ok(box.visible && !box.clipped && box.left >= 0 && box.right <= width, `${locale} filter ${index} fits without clipping`)
      assert.ok(box.width >= 44 && box.height >= 44, `${locale} filter ${index} has a 44px touch target`)
      for (const other of layout.controls.slice(0, index)) {
        assert.ok(box.left >= other.right || box.right <= other.left || box.top >= other.bottom || box.bottom <= other.top,
          `${locale} filters do not overlap`)
      }
    }
    if (locale === 'nl') {
      await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-testid="home-city-empty"] a.pill')) || document.querySelector('.tonight-tabs button')?.getAttribute('aria-pressed') === 'true'`), 10_000, { label: `${locale} Home shows its coming-soon hub links or selects its first Tonight tab` })
    }
    else {
      await waitFor(() => cdp.evaluate(`document.querySelector('.tonight-tabs button')?.getAttribute('aria-pressed') === 'true'`), 10_000, { label: `${locale} Home selects its first available Tonight tab` })
    }
    await click(cdp, { selector: 'footer button.lang-option', text: theme })
    const toastClose = '.tipami-toast-stack .tipami-toast-close'
    const dismissLabel = await waitFor(() => cdp.evaluate<string>(`document.querySelector('${toastClose}')?.getAttribute('aria-label')`), 8_000, { label: `${locale} theme confirmation` })
    assert.equal(dismissLabel, close, `${locale} toast has a localized dismiss control`)
    await click(cdp, toastClose)
    await waitFor(() => cdp.evaluate(`!document.querySelector('${toastClose}')`), 3_000, { label: `${locale} toast was dismissed` })
    console.log(`${locale} storefront fits ${width}px with wrapped Dine out filters.`)
  }

  await click(cdp, '[data-demo-notice] button')
  const noticeHidden = () => cdp.evaluate<boolean>(`document.querySelector('[data-demo-notice]')?.getClientRects().length === 0`)
  await waitFor(noticeHidden, 3_000, { label: 'the demo notice closes' })

  const picker = '[data-testid="global-location-picker"]'
  const results = `${picker} [role=dialog] button:has(span.truncate)`
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      window.fetch = async (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname === '/api/locations/search' && url.searchParams.get('q') === 'Wuppertal')
          await new Promise(resolve => { window.releaseCitySearch = resolve; });
        return request(resource, options);
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: `${origin}/` })
  // The outgoing Dutch page also has a picker. Wait for the English one
  // with the delayed city search installed before interacting with it.
  await waitFor(() => cdp.evaluate(`
    location.pathname === '/' && document.documentElement?.lang === 'en'
    && document.readyState !== 'loading'
    && document.querySelector('${picker} > button')?.getAttribute('aria-expanded') === 'false'
  `), 15_000, { label: 'the English storefront location picker is ready' })
  await waitFor(noticeHidden, 3_000, { label: 'the dismissal survives navigation in this tab' })
  const searchFocused = () => cdp.evaluate<boolean>(`document.activeElement?.matches('${picker} input[type=search]')`)
  await click(cdp, { selector: `${picker} > button` })
  await waitFor(searchFocused, 10_000, { label: 'opening the location picker focuses its search field' })
  for (const type of ['keyDown', 'keyUp'] as const)
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(() => cdp.evaluate(`document.activeElement?.matches('${picker} > button')
    && document.activeElement.getAttribute('aria-expanded') === 'false'`), 10_000, { label: 'Escape closes the picker and returns focus to the trigger' })
  for (const type of ['keyDown', 'keyUp'] as const)
    await cdp.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, ...(type === 'keyDown' ? { text: ' ' } : {}) })
  await waitFor(searchFocused, 10_000, { label: 'Space opens the picker and focuses search' })
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${results}')?.getClientRects().length)`), 15_000, { label: 'the location picker shows its initial cities' })
  await cdp.send('Input.insertText', { text: 'Wuppertal' })
  await waitFor(() => cdp.evaluate('typeof window.releaseCitySearch === "function"'), 10_000, { label: 'the new city request has started' })
  assert.equal(await cdp.evaluate(`document.querySelectorAll('${results}').length`), 0, 'Cities from the previous query cannot be selected')
  await cdp.evaluate('window.releaseCitySearch()')
  const result = await waitFor(() => cdp.evaluate<{ label: string, left: number, right: number } | null>(`(() => {
    const city = Array.from(document.querySelectorAll('${results}')).find(button =>
      button.querySelector('span.truncate')?.textContent.trim() === 'Wuppertal' && button.getClientRects().length);
    if (!city) return null;
    const { left, right } = city.closest('[role=dialog]').getBoundingClientRect();
    return { label: city.textContent.trim(), left, right };
  })()`), 15_000, { label: 'the real city search returns Wuppertal' })
  assert.ok(result.left >= 0 && result.right <= width, `The city picker fits ${width}px (${result.left} to ${result.right})`)
  await click(cdp, { selector: results, text: result.label })
  await waitFor(() => cdp.evaluate(`new URLSearchParams(location.search).get('region') === 'wuppertal'
    && document.readyState === 'complete' && document.querySelector('${picker} > button')?.innerText.includes('Wuppertal')`), 20_000, { label: 'the storefront reloads in the selected city' })
  console.log('The location picker waits for current results and reloads the storefront in the selected city.')

  await cdp.send('Page.navigate', { url: origin + '/de/terms' })
  const relatedPolicy = 'main a[href="/de/privacy"]'
  await waitFor(() => cdp.evaluate(`document.documentElement?.lang === 'de' && Boolean(document.querySelector('${relatedPolicy}'))`), 15_000, { label: 'German Terms links to German Privacy' })
  await cdp.evaluate('window.policyNavigationProbe = true')
  await click(cdp, relatedPolicy)
  await waitFor(() => cdp.evaluate(`location.pathname === '/de/privacy' && Boolean(document.querySelector('main a[href="/de/terms"]'))`), 15_000, { label: 'Privacy renders with a localized link back to Terms' })
  assert.equal(await cdp.evaluate('window.policyNavigationProbe === true'), true, 'Policy navigation preserves the open storefront document')
  await click(cdp, 'main a[href="/de/account"]')
  await waitFor(() => cdp.evaluate(`location.pathname === '/de/account' && document.documentElement?.lang === 'de' && Boolean(document.querySelector('main h1'))`), 15_000, { label: 'Account opens without switching language' })
  assert.equal(await cdp.evaluate('window.policyNavigationProbe === true'), true, 'The policy back link uses storefront routing')

  await click(cdp, '#lang-switch a[data-lang=nl]')
  await waitFor(() => cdp.evaluate(`document.documentElement?.lang === 'nl' && location.pathname === '/nl/account'`), 15_000, { label: 'Footer switches language while staying on Account' })
  console.log('Storefront policy links preserve the current language and the footer can switch language on Account.')
}
finally {
  await browser.close()
}
