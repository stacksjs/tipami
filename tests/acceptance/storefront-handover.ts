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
  await tap('Picked it up')
  await tap('On my way')
  const buyer = await launch(options)
  try {
    await buyer.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('tipami.visitor', ${JSON.stringify(visitor)})` })
    await buyer.cdp.send('Page.navigate', { url: site.origin + '/track?code=' + order.code })
    await waitFor(() => buyer.cdp.evaluate<boolean>('document.querySelector("#order-help")?.innerText.includes("0428")'), 15_000, { label: 'buyer can see the PIN' })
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
    console.log('Verified buyer and courier PIN handover at 320px.')
  }
  finally {
    await buyer.close()
  }
}
finally {
  await courier.close()
}
