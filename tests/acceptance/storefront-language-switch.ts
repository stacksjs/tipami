import { strict as assert } from 'node:assert'
import { Database } from 'bun:sqlite'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const site = new URL(Bun.argv[2])
assert(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'The locale journey requires a local seeded storefront')
const db = new Database(process.env.DB_DATABASE_PATH!, { readonly: true })
const receipt = db.query<{ tracking_token: string }, []>(
  "SELECT tracking_token FROM orders WHERE status = 'DELIVERED' AND tracking_token IS NOT NULL ORDER BY id LIMIT 1",
).get()
db.close()
assert(receipt, 'Seed data includes a completed order with a tracking link')
const fixtureCode = encodeURIComponent(receipt.tracking_token)
const browser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })
const { cdp } = browser
const footerPicker = (language: string) => `#lang-switch a[data-lang="${language}"]`
const listing = '[data-discover-slug="zur-schwebenden-laterne"]'

async function checkDiscover() {
  const state = '?region=wuppertal&q=Mettwurstchen#main-content'
  await cdp.send('Page.navigate', { url: site.origin + '/de/discover' + state })
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${listing}')?.getClientRects().length)`),
    15_000, { label: 'German Discover finds the seeded restaurant by an ingredient' })
  await cdp.evaluate('window.localeCheckDocument = true')
  await click(cdp, footerPicker('nl'))
  await waitFor(() => cdp.evaluate("document.documentElement.lang === 'nl' && location.pathname === '/nl/discover'"),
    12_000, { label: 'the footer switches the Discover page to Dutch' })
  assert.equal(await cdp.evaluate('window.localeCheckDocument'), true, 'The switch uses the storefront router')
  assert.equal(await cdp.evaluate('location.search + location.hash'), state, 'Discover keeps its region, query, and section')
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${listing}')?.getClientRects().length)`),
    15_000, { label: 'Dutch Discover still finds the same restaurant in Wuppertal' })
}

async function checkReceipt() {
  const state = `?code=${fixtureCode}#main-content`
  await cdp.send('Page.navigate', { url: site.origin + '/de/track' + state })
  await waitFor(() => cdp.evaluate("!!document.querySelector('main .order-progress')"),
    15_000, { label: 'the seeded receipt opens through its public tracking link' })
  await click(cdp, footerPicker('en'))
  await waitFor(() => cdp.evaluate("document.documentElement.lang === 'en' && location.pathname === '/track'"),
    12_000, { label: 'the footer switches the receipt to English' })
  assert.equal(await cdp.evaluate(`location.search + location.hash === ${JSON.stringify(state)}`), true, 'Tracking retains the same order code and section')
  await waitFor(() => cdp.evaluate("!!document.querySelector('main .order-progress')"),
    15_000, { label: 'the same receipt opens in English' })
}

try {
  const failures: unknown[] = []
  for (const check of [checkDiscover, checkReceipt]) {
    try { await check() }
    catch (error) { failures.push(error) }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map(error => String(error)).join('\n'))
  console.log('Discover and tracking retain their existing URL state through Tipami’s footer language picker.')
}
finally {
  await browser.close()
}
