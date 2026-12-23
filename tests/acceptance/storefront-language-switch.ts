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

async function checkMenuControls() {
  const dishButton = (label: string) => `[data-menu-timed] button[aria-label="${label}"]`
  for (const [path, add, more, fewer] of [
    ['/de', 'Elote hinzufügen', 'Elote: eins mehr', 'Elote: eins weniger'],
    ['/nl', 'Elote toevoegen', 'Elote: één meer', 'Elote: één minder'],
    ['', 'Add Elote', 'One more Elote', 'One fewer Elote'],
  ] as const) {
    await cdp.send('Page.navigate', { url: site.origin + path + '/places/marisol-cocina' })
    await click(cdp, dishButton(add), { timeoutMs: 20_000 })
    await click(cdp, dishButton(more))
    await click(cdp, dishButton(fewer))
    await click(cdp, dishButton(fewer))
    await waitFor(() => cdp.evaluate<boolean>(`Boolean(document.querySelector('${dishButton(add)}')?.getClientRects().length)`),
      5_000, { label: `${add} returns after removing the last serving` })
  }
}

async function checkCheckoutLayout() {
  for (const path of ['', '/de', '/nl']) {
    await cdp.send('Page.navigate', { url: site.origin + path + '/places/nonna-pia' })
    const dish = '.place-dish-card button[aria-label*="Bread and Oil"]'
    await click(cdp, dish, { timeoutMs: 25_000 })
    await waitFor(() => cdp.evaluate(`document.querySelectorAll('${dish}').length === 2`), 5000)
    await waitFor(() => cdp.evaluate("!!document.querySelector('[data-testid=header-carts-link]')?.offsetWidth"), 5000)
    assert.ok(await cdp.evaluate(`(() => {
      const brand = document.querySelector('.storefront-brand')
      const signIn = document.querySelector('#account-link span')
      const controls = [...document.querySelectorAll('.storefront-header .header-icon-pill')].filter(el => el.offsetWidth)
      return signIn.scrollWidth <= signIn.clientWidth
        && brand.getBoundingClientRect().right <= Math.min(...controls.map(button => button.getBoundingClientRect().left))
        && controls.every(button => button.offsetWidth >= 44 && button.offsetHeight >= 44)
    })()`), path + ' header leaves the brand and cart controls unobstructed')
    const menuFits = await cdp.evaluate(`(() => {
      const controls = [...document.querySelectorAll('${dish}')]
      const name = controls[0].closest('.place-dish-card').querySelector('[id^=dish-name-]')
      return name.clientWidth >= 120 && controls.every(button => button.offsetHeight >= 44 && button.offsetWidth >= 44)
    })()`)
    await click(cdp, '[data-testid="place-floating-view-cart"]')
    const row = '[data-checkout-step=cart] li:has(.qty-pill)'
    await waitFor(() => cdp.evaluate(`!!document.querySelector('${row}')?.offsetWidth`), 5000)
    const menuPrice = await cdp.evaluate(`document.querySelector('${dish}').closest('.place-dish-card').querySelector('.tabular-nums').textContent.trim()`)
    assert.ok(menuPrice)
    assert.equal(await cdp.evaluate(`document.querySelector('${row} .tabular-nums').textContent.trim()`), menuPrice, path + ' basket retains the menu price format')
    const basketFits = await cdp.evaluate(`(() => {
      const item = document.querySelector('${row}')
      const title = item.querySelector('p')
      const price = item.querySelector('.tabular-nums')
      const pill = item.querySelector('.qty-pill')
      return title.clientWidth >= 120 && item.scrollWidth <= item.clientWidth
        && [title, price].every(el => el.scrollWidth <= el.clientWidth)
        && [...pill.querySelectorAll('button')].every(button => button.offsetHeight >= 44 && button.offsetWidth >= 44)
    })()`)
    await click(cdp, '[data-checkout-step=cart] .checkout-foot button')
    await click(cdp, '[data-checkout-step=addons] .checkout-foot button')
    await waitFor(() => cdp.evaluate("!!document.querySelector('[data-checkout-step=checkout] .segmented')?.offsetWidth"), 5000)
    await waitFor(() => cdp.evaluate("document.activeElement.matches('.checkout-bar-title')"), 5000, { label: 'Checkout receives keyboard focus' })
    const choicesVisible = await cdp.evaluate(`(() => {
      const bar = document.querySelector('.checkout-bar')
      const modes = [...document.querySelectorAll('[data-checkout-step=checkout] .segmented button')]
      return modes.length === 2 && modes.every(button => {
        const rect = button.getBoundingClientRect()
        return rect.top >= bar.getBoundingClientRect().bottom && rect.bottom <= innerHeight && rect.height >= 44
      })
    })()`)
    assert.deepEqual({ menuFits, basketFits, choicesVisible }, { menuFits: true, basketFits: true, choicesVisible: true }, path + ' quantity controls and fulfilment fit at 320px')

    const locale = path.slice(1) || 'en'
    const messages = Bun.YAML.parse(await Bun.file(`locales/${locale}.yml`).text()) as { checkout: { closed_schedule: string }, order: { pickup: string } }
    // A place that delivers opens on delivery, and this journey collects.
    assert.equal(await cdp.evaluate(`(() => {
      const pickup = [...document.querySelectorAll('[data-checkout-step=checkout] .segmented button')].find(button => button.textContent.trim().endsWith(${JSON.stringify(messages.order.pickup)}))
      pickup?.click()
      return Boolean(pickup)
    })()`), true, path + ' offers pickup at checkout')
    await click(cdp, '.time-cards .time-card:last-child')
    await click(cdp, '.day-chips .day-chip:nth-of-type(2)')
    await waitFor(() => cdp.evaluate("document.querySelector('.day-chip:nth-of-type(2)')?.getAttribute('aria-pressed') === 'true'"), 5000)
    await click(cdp, '.schedule-window:nth-of-type(2)')
    await waitFor(() => cdp.evaluate("document.querySelector('.schedule-window:nth-of-type(2) input')?.checked === true"), 5000)
    const summary = await cdp.evaluate<string>("document.querySelector('.schedule-windows ~ [aria-live]').textContent.trim()")
    assert.ok(summary.includes(await cdp.evaluate<string>("document.querySelector('.schedule-window:nth-of-type(2) span').textContent.trim()")))
    await click(cdp, '.schedule-windows ~ button.storefront-cta')
    await waitFor(() => cdp.evaluate("!!document.querySelector('[data-checkout-step=checkout] .checkout-foot button:enabled')?.offsetWidth"), 5000)
    assert.equal(await cdp.evaluate("document.querySelector('#order-timing-heading + p').textContent.trim()"), summary)
    const timing = await cdp.evaluate<string>("document.querySelector('[aria-labelledby=order-timing-heading]').innerText")
    assert.ok(!timing.includes(messages.checkout.closed_schedule), locale + ' no longer asks for a time after scheduling')

    await click(cdp, '.checkout-bar .checkout-back')
    await waitFor(() => cdp.evaluate("document.activeElement.matches('[data-checkout-step=cart] h2')"), 5000, { label: 'Back returns to the basket heading' })
    await click(cdp, row + ' .qty-pill button:first-child')
    await waitFor(() => cdp.evaluate(`!document.querySelector('${row}')`), 5000)
  }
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
  for (const check of [checkDiscover, checkReceipt, checkMenuControls, checkCheckoutLayout]) {
    try { await check() }
    catch (error) { failures.push(error) }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map(error => String(error)).join('\n'))
  console.log('Discover and tracking retain URL state. Menu controls, basket quantities, pickup scheduling and checkout navigation fit at 320px in all three languages.')
}
finally {
  await browser.close()
}
