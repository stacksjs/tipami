import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, waitFor } from '@stacksjs/testing/browser'

const selectMarket = '#coverage-market'
const coverage = 'section[aria-labelledby=courier-coverage]'
const roster = `${coverage} ul[aria-label]`
const la = 'los-angeles'
const nrw = 'nordrhein-westfalen'

export async function verifyMarketplaceCoverage(cdp: Cdp, origin: string, signIn: () => Promise<void>) {
  const url = (locale: string, market?: string) => '/marketplace?' + new URLSearchParams({
    section: 'coverage', locale, ...(market ? { market } : {}),
  })
  const selected = (name: string) => waitFor(() => cdp.evaluate<boolean>(
    `document.querySelector('${selectMarket}')?.selectedOptions[0]?.textContent.trim() === ${JSON.stringify(name)}`),
  15_000, { label: `Courier Coverage selects ${name}` })
  const currentMarket = () => cdp.evaluate<string | null>('new URLSearchParams(location.search).get("market")')
  const rosaAction = (action: string) => waitFor(() => cdp.evaluate<boolean>(
    `Boolean(document.querySelector('${roster} button[aria-label="${action} Rosa Delgado"]'))`),
  12_000, { label: `Los Angeles courier Rosa Delgado has the ${action} action` })
  async function choose(name: string) {
    assert(await cdp.evaluate<boolean>(`(() => {
      const field = document.querySelector('${selectMarket}');
      const option = Array.from(field.options).find(entry => entry.textContent.trim() === ${JSON.stringify(name)});
      if (!option) return false;
      field.value = option.value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`), 'The market is in the authorized roster')
  }

  await cdp.send('Page.navigate', { url: origin + url('en') })
  await selected('Los Angeles')
  await rosaAction('Remove courier')
  await choose('Nordrhein-Westfalen')
  await rosaAction('Assign courier')
  assert.equal(await currentMarket(), nrw, 'The selected market is shareable')

  await cdp.evaluate('history.back()')
  await selected('Los Angeles')
  await rosaAction('Remove courier')
  assert.equal(await currentMarket(), null)
  await cdp.evaluate('history.forward()')
  await selected('Nordrhein-Westfalen')
  await rosaAction('Assign courier')

  await click(cdp, '.marketplace-language[lang=de]')
  await waitFor(() => cdp.evaluate(`document.querySelector('${coverage}')?.closest('[lang]')?.lang === 'de'`), 15_000)
  await selected('Nordrhein-Westfalen')
  assert.equal(await currentMarket(), nrw)
  const beforeReload = await cdp.evaluate<number>('performance.timeOrigin')
  await cdp.send('Page.reload')
  await waitFor(() => cdp.evaluate<boolean>(`performance.timeOrigin > ${beforeReload}`),
    15_000, { label: 'the coverage page loads a new document' })
  await selected('Nordrhein-Westfalen')
  assert.equal(await currentMarket(), nrw)

  await cdp.send('Page.navigate', { url: origin + url('en', 'unavailable-market') })
  await waitFor(() => cdp.evaluate(`document.querySelector('${selectMarket} option[value="${la}"]')
    && document.querySelector('${selectMarket}').value === ''
    && document.querySelector('${coverage} [role=status]')?.innerText.includes('This market is unavailable')`),
    15_000, { label: 'an unavailable market does not substitute another market' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${roster}'))`), false)
  await choose('Los Angeles')
  await rosaAction('Remove courier')
  assert.equal(await currentMarket(), la)

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (resource, options) => {
        const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname;
        if (path !== '/api/admin/courier-coverage' || !sessionStorage.getItem('deny-coverage-once'))
          return original(resource, options);
        sessionStorage.removeItem('deny-coverage-once');
        const headers = new Headers(options?.headers);
        headers.delete('Authorization');
        const response = await original(resource, { ...options, credentials: 'omit', headers });
        window.coverageDeniedStatus = response.status;
        return response;
      };
    })()`,
  })
  await cdp.evaluate(`sessionStorage.setItem('deny-coverage-once', '1')`)
  const requested = url('de', nrw)
  await cdp.send('Page.navigate', { url: origin + requested })
  await waitFor(() => cdp.evaluate('window.coverageDeniedStatus === 401'), 15_000, { label: 'the real coverage API denies an expired session' })
  const signInLink = '.marketplace-shell [role=alert] a[href^="/login?"]'
  const href = await waitFor(() => cdp.evaluate<string | null>(`document.querySelector('${signInLink}')?.getAttribute('href') ?? null`), 10_000)
  assert.equal(new URL(href, origin).searchParams.get('next'), requested)
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${roster}'))`), false)
  await cdp.send('Network.clearBrowserCookies', {})
  await click(cdp, signInLink)
  await signIn()
  await selected('Nordrhein-Westfalen')
  assert.equal(await currentMarket(), nrw)
  console.log('Marketplace retains the authorized courier market through history, language, reload, and sign-in, and hides actions for an unavailable market.')
}
