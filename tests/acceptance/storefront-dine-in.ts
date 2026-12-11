import type { TableSession } from '../../app/Actions/Dine/tables'
import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const origin = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247').origin
assert.equal(new URL(origin).hostname, '127.0.0.1', 'The table journey mutates only a disposable local demo')
const slug = 'marisol-cocina'
const dishes = ['Elote', 'Quesadilla de Huitlacoche'] as const
const options = { shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } }
const merchant = await launch(options)

try {
  const kitchen = merchant.cdp
  await kitchen.send('Page.navigate', { url: origin + '/account' })
  for (const [type, value] of [['email', 'tworooms@tipami.test'], ['password', DEMO_PASSWORD]] as const) {
    await click(kitchen, `main form input[type=${type}]`)
    await kitchen.send('Input.insertText', { text: value })
  }
  await click(kitchen, 'main form button[type=submit]')
  await waitFor(() => kitchen.evaluate('Boolean(localStorage.getItem("tipami.auth"))'), 15_000, { label: 'the seeded restaurant owner signs in' })
  await kitchen.send('Page.navigate', { url: origin + '/codes/' + slug })
  const printedUrl = await waitFor(() => kitchen.evaluate<string | undefined>(`(() => {
    const card = document.querySelector('main .code-card');
    return card?.querySelector('svg path') ? card.querySelector('p.break-all')?.textContent.trim() : undefined;
  })()`), 20_000, { label: 'the owner sees a printed table URL next to its QR image' })
  const tableUrl = new URL(printedUrl)
  assert.equal(tableUrl.origin, origin)
  assert.match(tableUrl.pathname, /^\/t\/[a-f0-9]{32}$/i)

  const buyer = await launch(options)
  try {
    const { cdp } = buyer
    const table = async () => {
      const token = tableUrl.pathname.split('/').at(-1)!
      const result = await fetch(`${origin}/api/table-sessions/${token}`, { signal: AbortSignal.timeout(10_000) })
      assert.equal(result.status, 200)
      return (await result.json()).data as TableSession & { testCheckout: boolean }
    }
    const readTab = (text: string) => waitFor(() => cdp.evaluate<boolean>(
      `document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`),
    15_000, { label: `the diner sees "${text}" on the table tab` })

    await cdp.send('Page.navigate', { url: tableUrl.href })
    await readTab('Your tab is open')
    const firstVisit = await table()
    assert.equal(firstVisit.business.slug, slug)
    assert.equal(firstVisit.table.label, '1')
    assert.deepEqual(firstVisit.rounds, [])

    for (const [index, dish] of dishes.entries()) {
      await click(cdp, { selector: 'main a[href^="/places/"]', text: index === 0 ? 'See the menu' : 'Order more' })
      await click(cdp, `button[aria-label="Add ${dish}"]`, { timeoutMs: 20_000 })
      await click(cdp, '[data-testid="place-floating-view-cart"]')
      await click(cdp, { selector: '[data-checkout-step="cart"] .checkout-foot button', text: 'Go to checkout' })
      await click(cdp, { selector: '[data-checkout-step="addons"] .checkout-foot button', text: 'No thanks' })
      await click(cdp, '[data-checkout-step="checkout"] .checkout-foot button')
      const receipt = '[data-order-receipt] a[href^="/t/"]'
      const returnPath = await waitFor(() => cdp.evaluate<string | undefined>(
        `document.querySelector('${receipt}')?.getAttribute('href')`),
      20_000, { label: `the order confirmation for ${dish} returns to the table` })
      assert.equal(returnPath, tableUrl.pathname)
      await click(cdp, receipt)
      await readTab(`Round ${index + 1}`)
      await readTab(dish)
      const current = await table()
      assert.equal(current.tab.id, firstVisit.tab.id)
      assert.deepEqual(current.rounds.map(round => round.items.map(item => item.name)), dishes.slice(0, index + 1).map(name => [name]))
    }

    const ordered = await table()
    const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: ordered.business.currency })
    assert(ordered.rounds.every(round => round.totalCents > 0))
    assert.equal(ordered.tab.totalCents, ordered.rounds.reduce((sum, round) => sum + round.totalCents, 0))
    await readTab(money.format(ordered.tab.totalCents / 100))

    // The kitchen gets two tickets with the table label and can serve both.
    await kitchen.send('Page.navigate', { url: origin + '/kitchen?business=' + slug })
    for (const [index, round] of ordered.rounds.entries()) {
      const ticket = `article[data-order-id="${round.orderId}"]`
      await waitFor(() => kitchen.evaluate<boolean>(`(() => {
        const text = document.querySelector('${ticket}')?.innerText;
        return text?.includes('Table 1') && text.includes(${JSON.stringify(dishes[index])});
      })()`), 20_000, { label: `the kitchen receives round ${index + 1} at Table 1` })
      for (const text of ['Start cooking', 'Ready', 'Served'])
        await click(kitchen, { selector: `${ticket} button.storefront-cta`, text })
      await waitFor(async () => (await table()).rounds.find(entry => entry.orderId === round.orderId)?.status === 'DELIVERED',
        15_000, { label: `the table records round ${index + 1} as served` })
    }

    // This CI environment deliberately has no provider credentials.
    assert.equal((await table()).testCheckout, false)
    await readTab('Test checkout is currently unavailable.')
    console.log('The restaurant’s table code opened one tab, both browser orders reached its kitchen, and the operator served both rounds.')
  }
  finally {
    await buyer.close()
  }
}
finally {
  await merchant.close()
}
