import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { requireHandoverPin } from './handover-fixture'

const site = new URL(Bun.argv[2]!)
assert.equal(site.origin, process.env.APP_URL)
assert.equal(site.hostname, '127.0.0.1')
assert.equal(process.env.APP_ENV, 'development')
assert(process.env.RUNNER_TEMP && process.env.DB_DATABASE_PATH?.startsWith(process.env.RUNNER_TEMP + '/'))
using database = new Database(process.env.DB_DATABASE_PATH, { readonly: true })
// Signing in as the demo buyer must never claim a seeded visitor's delivery.
const account = database.query(`
  SELECT c.id FROM users u JOIN customers c ON c.user_id = u.id
  WHERE u.email = 'customer@tipami.test' AND c.email = 'account-' || u.id || '@demo.tipami.invalid'
`).get()
assert(account, 'The demo buyer has a dedicated customer profile')
assert.equal(database.query(`
  SELECT 1 FROM customers WHERE email LIKE 'visitor-%@demo.tipami.invalid' AND user_id IS NOT NULL
`).get(), null, 'Seeded guest profiles stay independent of signed-in accounts')
const order = database.query<{ id: number, email: string, code: string, buyer: string }, []>(`
  SELECT o.id, u.email, o.tracking_token AS code, b.email AS buyer
  FROM couriers c JOIN users u ON u.id = c.user_id
  JOIN delivery_routes r ON r.courier_id = c.id
  JOIN delivery_stops s ON s.delivery_route_id = r.id AND s.type = 'pickup'
  JOIN orders o ON o.id = s.order_id JOIN customers b ON b.id = o.customer_id
  WHERE c.name = 'Rosa Delgado' AND r.status = 'planned' AND b.user_id IS NULL
  ORDER BY r.id LIMIT 1
`).get()
assert(order)
const visitor = /^visitor-(.+)@demo\.tipami\.invalid$/.exec(order.buyer)?.[1]
assert(visitor)
requireHandoverPin(order.code)

const options = { shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 }
const courier = await launch(options)
const { cdp } = courier
const advance = '[data-testid="courier-advance"]'
async function tap(title: string) {
  await waitFor(() => cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('${advance}')).some(b => b.getClientRects().length && !b.disabled && b.innerText.trim() === '${title}')`), 15_000, { label: title })
  await click(cdp, advance + ':not([disabled])')
}
try {
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  for (const [type, value] of [['email', order.email], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, `main form input[type=${type}]`)
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, 'main form button[type=submit]')
  await waitFor(() => cdp.evaluate('Boolean(localStorage.getItem("tipami.auth"))'), 15_000, { label: 'courier signed in' })
  await cdp.send('Page.navigate', { url: site.origin + '/courier' })
  await tap('On my way')
  // A profile edit must leave both legs of the current route unchanged.
  await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('#courier-vehicle')?.value === 'motor_vehicle'`), 10_000, { label: 'assigned motor vehicle' })
  await cdp.evaluate(`document.querySelector('#courier-vehicle').focus()`)
  for (const type of ['keyDown', 'keyUp'])
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 })
  await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('#courier-vehicle').value === 'bicycle'`), 5_000, { label: 'choose bicycle' })
  await click(cdp, 'form:has(#courier-vehicle) button[type=submit]:not([disabled])')
  await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('form:has(#courier-vehicle) [role=status]')?.innerText.includes('Vehicle saved.')`), 10_000, { label: 'save the next vehicle' })
  const beforeReload = await cdp.evaluate<number>('performance.timeOrigin')
  await cdp.send('Page.reload')
  await waitFor(() => cdp.evaluate<boolean>(`performance.timeOrigin > ${beforeReload} && document.querySelector('#courier-vehicle')?.value === 'bicycle'`), 15_000, { label: 'persist bicycle after reload' })
  async function checkDirections() {
    const links = await cdp.evaluate<{ href: string, fits: boolean }[]>(`Array.from(document.querySelectorAll('a[href^="https://www.google.com/maps/dir/"], a[href^="https://maps.apple.com/"]'))
      .filter(a => a.getClientRects().length)
      .map(a => {
        const rect = a.getBoundingClientRect()
        return { href: a.href, fits: rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth && a.scrollWidth <= a.clientWidth }
      })`)
    assert.equal(links.length, 2)
    assert(links.every(link => link.fits), 'Both navigation targets fit the narrow screen and are at least 44px tall')
    const urls = links.map(link => new URL(link.href))
    const apple = urls.find(url => url.hostname === 'maps.apple.com')!
    const google = urls.find(url => url.hostname === 'www.google.com')!
    assert.equal(apple.searchParams.get('dirflg'), 'd')
    assert.equal(google.searchParams.get('travelmode'), 'driving')
    assert.equal(apple.searchParams.get('daddr'), google.searchParams.get('destination'))
    return apple.searchParams.get('daddr')
  }
  const pickup = await checkDirections()
  assert(pickup)
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  await waitFor(() => cdp.evaluate<boolean>(`document.documentElement.dataset.theme === 'dark'`), 5_000, { label: 'dark courier controls' })
  await tap('Picked it up')
  await tap('On my way')
  assert.notEqual(await checkDirections(), pickup)
  const buyer = await launch(options)
  try {
    await buyer.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('tipami.visitor', ${JSON.stringify(visitor)})` })
    await buyer.cdp.send('Page.navigate', { url: site.origin + '/track?code=' + order.code })
    await waitFor(() => buyer.cdp.evaluate<boolean>('document.querySelector("#order-help")?.innerText.includes("0428")'), 15_000, { label: 'buyer can see the PIN' })
    await click(cdp, { selector: 'button[aria-expanded]', text: 'Message the customer' })
    const quickReply = '[data-order-thread] .order-thread-quick button'
    await click(cdp, { selector: quickReply, text: 'On my way' })
    await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('[data-order-thread] .order-thread-line')?.innerText === 'On my way'`),
      10_000, { label: 'courier sees the sent message' })
    await click(buyer.cdp, '.courier-card-message')
    await waitFor(() => buyer.cdp.evaluate<boolean>(`document.querySelector('[data-order-thread] .order-thread-line')?.innerText === 'On my way'`),
      10_000, { label: 'buyer reads the courier message' })
    await click(buyer.cdp, { selector: quickReply, text: 'The gate is open' })
    await waitFor(() => cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('[data-order-thread] .order-thread-line'), el => el.innerText).join('|') === 'On my way|The gate is open'`),
      30_000, { label: 'buyer reply appears under the original message' })
    for (const client of [buyer, courier])
      assert(await client.cdp.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth'))
    for (const text of ['0000', '0428']) {
      await click(cdp, '#handover-pin')
      await cdp.send('Input.insertText', { text })
      await tap('Handed it over')
      if (text === '0000')
        await waitFor(() => cdp.evaluate<boolean>('document.querySelector("#pin-feedback")?.innerText.includes("didn’t match")'), 12_000, { label: 'inline PIN mismatch' })
    }
    await waitFor(() => buyer.cdp.evaluate<boolean>('document.body.innerText.includes("Delivered") && !document.body.innerText.includes("0428")'), 30_000, { label: 'delivery clears PIN' })
    console.log('Verified the courier vehicle change, both navigation apps and buyer PIN handover at 320px.')
  }
  finally {
    await buyer.close()
  }
}
finally {
  await courier.close()
}
