import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, waitFor } from '@stacksjs/testing/browser'

const balances = 'section[aria-labelledby=marketplace-balances]'
const statementHeading = `${balances} [data-currency="usd"] h3[tabindex="-1"]`
const courier = 'Rosa Delgado'
const statementKey = 'courier/1/usd'
const signInLink = '.marketplace-shell [role=alert] a[href^="/login?"]'

export async function verifyMarketplaceBalances(cdp: Cdp, origin: string, signIn: () => Promise<void>) {
  const listUrl = origin + '/marketplace?section=balances&locale=en'
  const statementUrl = (locale: string, statement: string) => '/marketplace?' + new URLSearchParams({
    section: 'balances', locale, statement,
  })
  const hasStatement = () => cdp.evaluate<boolean>(`document.querySelector('${statementHeading}')?.textContent.trim() === ${JSON.stringify(courier)}`)
  const currentStatement = () => cdp.evaluate<string | null>(`new URLSearchParams(location.search).get('statement')`)
  const hasBalances = () => cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('${balances} ul button'))
    .some(button => button.textContent.includes(${JSON.stringify(courier)}))`)

  await cdp.send('Page.navigate', { url: listUrl })
  await waitFor(hasBalances, 15_000, { label: 'the Marketplace lists the seeded courier balance' })
  await click(cdp, { selector: `${balances} ul button > span:first-child`, text: courier })
  await waitFor(hasStatement, 15_000, { label: 'the authorized API opens the USD statement' })
  assert.equal(await currentStatement(), statementKey, 'The party and currency are stored in the URL')
  await waitFor(() => cdp.evaluate(`document.activeElement?.matches('${statementHeading}')`), 5_000, { label: 'the opened statement takes focus' })

  await cdp.evaluate('history.back()')
  await waitFor(hasBalances, 15_000, { label: 'Back returns to the balances list' })
  assert.equal(await currentStatement(), null)
  await cdp.evaluate('history.forward()')
  await waitFor(hasStatement, 15_000, { label: 'Forward restores the selected statement' })

  await click(cdp, '.marketplace-language[lang=de]')
  await waitFor(() => cdp.evaluate(`document.querySelector('${balances}')?.closest('[lang]')?.lang === 'de'`), 15_000,
    { label: 'the operator switches to German' })
  await waitFor(hasStatement, 15_000, { label: 'the active statement stays open in German' })
  assert.equal(await currentStatement(), statementKey)
  const beforeReload = await cdp.evaluate<number>('performance.timeOrigin')
  await cdp.send('Page.reload')
  await waitFor(() => cdp.evaluate<boolean>(`performance.timeOrigin > ${beforeReload}`),
    15_000, { label: 'the balances page loads a new document' })
  await waitFor(hasStatement, 15_000, { label: 'the same ledger reopens after reload' })
  assert.equal(await currentStatement(), statementKey)

  await cdp.send('Page.navigate', { url: origin + statementUrl('en', 'business/9999999/usd') })
  await waitFor(() => cdp.evaluate(`document.querySelector('.marketplace-shell [role=alert]')?.textContent.includes('No statement for that party')`),
    15_000, { label: 'the protected ledger reports a missing party' })
  assert.equal(await hasStatement(), false)
  await click(cdp, { selector: '.marketplace-shell [role=alert] button', text: 'All balances' })
  await waitFor(hasBalances, 15_000, { label: 'a missing statement can return to the balances list' })

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (resource, options) => {
        const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname;
        if (path !== '/api/money/courier/1' || !sessionStorage.getItem('deny-statement-once'))
          return original(resource, options);
        sessionStorage.removeItem('deny-statement-once');
        const headers = new Headers(options?.headers);
        headers.delete('Authorization');
        const response = await original(resource, { ...options, credentials: 'omit', headers });
        window.statementDeniedStatus = response.status;
        return response;
      };
    })()`,
  })
  await cdp.evaluate(`sessionStorage.setItem('deny-statement-once', '1')`)
  const afterSignIn = statementUrl('de', statementKey)
  await cdp.send('Page.navigate', { url: origin + afterSignIn })
  await waitFor(() => cdp.evaluate('window.statementDeniedStatus === 401'), 15_000, { label: 'the real statement API denies a request whose session expired' })
  const link = await waitFor(() => cdp.evaluate<string | null>(`document.querySelector('${signInLink}')?.getAttribute('href') ?? null`), 10_000)
  assert.equal(new URL(link, origin).searchParams.get('next'), afterSignIn)
  assert.equal(await hasStatement(), false, 'The denied response leaves no statement visible')
  await cdp.send('Network.clearBrowserCookies', {})
  await click(cdp, signInLink)
  await signIn()
  await waitFor(hasStatement, 15_000, { label: 'signing in opens the same courier and currency' })
  assert.equal(await currentStatement(), statementKey)
  console.log('Marketplace opens the same authorized balance statement after Back, Forward, language change, reload, and signing in again.')
}
