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
    const sessionPath = '/api/table-sessions/' + tableUrl.pathname.split('/').at(-1)!
    // Only the browser that opened this tab has its HttpOnly membership cookie.
    // Keep the join secret in that browser when reading the order evidence.
    const table = () => cdp.evaluate<TableSession & { testCheckout: boolean }>(`(async () => {
      const result = await fetch(${JSON.stringify(sessionPath)}, {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      })
      if (result.status !== 200)
        throw new Error('The diner could not read the open tab (' + result.status + ')')
      const { table, business, tab, rounds, testCheckout } = (await result.json()).data
      return { table, business, tab, rounds, testCheckout }
    })()`)
    const readTab = (text: string) => waitFor(() => cdp.evaluate<boolean>(
      `document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`),
    15_000, { label: `the diner sees "${text}" on the table tab` })

    await cdp.send('Page.navigate', { url: tableUrl.href })
    await readTab('Your tab is open')
    const outside = await fetch(origin + sessionPath, { signal: AbortSignal.timeout(10_000) })
    assert.equal(outside.status, 403)
    assert.equal((await outside.json()).code, 'tab_private')
    const firstVisit = await table()
    assert.equal(firstVisit.business.slug, slug)
    assert.equal(firstVisit.table.label, '1')
    assert.deepEqual(firstVisit.rounds, [])

    for (const [index, dish] of dishes.entries()) {
      await click(cdp, { selector: 'main a[href^="/places/"]', text: index === 0 ? 'See the menu' : 'Order more' })
      if (index === 0)
        await click(cdp, `[data-menu-timed] button[aria-label="Add ${dishes[1]}"]`, { timeoutMs: 20_000 })
      await click(cdp, `[data-menu-timed] button[aria-label="Add ${dish}"]`, { timeoutMs: 20_000 })
      if (index === 0) {
        const key = `${slug}.tab.${firstVisit.tab.id}`
        const card = `[data-cart-key="${key}"]`
        await waitFor(() => cdp.evaluate<boolean>(`JSON.parse(localStorage.getItem('tipami.cart.${key}'))?.lines?.length === 2`))
        await cdp.send('Page.navigate', { url: origin + '/carts' })
        const link = await waitFor(() => cdp.evaluate<string>(`document.querySelector('${card} .multi-cart-primary')?.href`),
          15_000, { label: 'Carts can resume the private table with its membership cookie' })
        const resume = new URL(link)
        assert.equal(resume.pathname, '/places/' + slug)
        assert.equal(resume.searchParams.get('table'), tableUrl.pathname.split('/').at(-1))
        assert.equal(resume.searchParams.get('tab'), String(firstVisit.tab.id))
        assert.ok(await cdp.evaluate<boolean>(`document.querySelector('${card}').innerText.includes('Dine in') && !document.querySelector('${card} .multi-cart-secondary')`))
        await click(cdp, card + ' .multi-cart-primary')
        await waitFor(() => cdp.evaluate<boolean>(`document.querySelectorAll('[data-checkout-step="cart"] li:has(.qty-pill)').length === 2`),
          15_000, { label: 'both saved dishes return in the open cart' })
      }
      else {
        await click(cdp, '[data-testid="place-floating-view-cart"]')
      }
      if (index === 0) {
        const rows = '[data-checkout-step="cart"] li:has(.qty-pill)'
        await waitFor(() => cdp.evaluate<boolean>(`document.querySelectorAll('${rows}').length === 2`),
          10_000, { label: 'both dishes appear in the basket' })
        // Remove the first dish without moving keyboard focus off the second.
        await cdp.evaluate(`(() => {
          const [first, second] = document.querySelectorAll('${rows}');
          second.querySelector('.qty-pill button:last-child').focus();
          first.querySelector('.qty-pill button').click();
        })()`)
        await waitFor(() => cdp.evaluate<boolean>(`document.querySelectorAll('${rows}').length === 1`),
          5_000, { label: 'the first basket row disappears' })
        assert.ok(await cdp.evaluate<boolean>(`document.activeElement === document.querySelector('${rows} .qty-pill button:last-child')`),
          'the remaining dish keeps keyboard focus')
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
        await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('${rows} .qty-pill span')?.innerText === '2'`),
          5_000, { label: 'Enter adds one to the remaining dish' })
        await click(cdp, rows + ' .qty-pill button:first-child')
        await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('${rows} .qty-pill span')?.innerText === '1'`),
          5_000, { label: 'restore the requested quantity before ordering' })
      }
      await click(cdp, { selector: '[data-checkout-step="cart"] .checkout-foot button', text: 'Go to checkout' })
      await click(cdp, { selector: '[data-checkout-step="addons"] .checkout-foot button', text: 'No thanks' })
      await click(cdp, '[data-checkout-step="checkout"] .checkout-foot button')
      await click(cdp, { selector: '[data-checkout-step="review"] .checkout-foot button', text: 'Confirm order' })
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
      const nextTicket = ordered.rounds[index + 1]
      if (nextTicket) {
        const next = `article[data-order-id="${nextTicket.orderId}"] button.storefront-cta`
        await waitFor(() => kitchen.evaluate<boolean>(`(() => {
          const button = document.querySelector('${next}');
          if (!button?.innerText.includes('Start cooking')) return false;
          button.focus();
          return document.activeElement === button;
        })()`), 10_000, { label: 'focus the next ticket before serving the first' })
        // Activate the first ticket without moving the operator's keyboard focus.
        for (const text of ['Start cooking', 'Ready', 'Served']) {
          await waitFor(() => kitchen.evaluate<boolean>(`(() => {
            const button = document.querySelector('${ticket} button.storefront-cta');
            if (button?.innerText.trim() !== '${text}' || button.disabled) return false;
            button.click();
            return true;
          })()`), 10_000, { label: `advance the first ticket with ${text}` })
        }
        await waitFor(() => kitchen.evaluate<boolean>(`!document.querySelector('${ticket}')`), 10_000, { label: 'the served ticket leaves the active queue' })
        assert.ok(await kitchen.evaluate<boolean>(`document.activeElement === document.querySelector('${next}')`), 'focus stays on the second ticket after the first leaves')
      }
      else {
        for (const text of ['Start cooking', 'Ready', 'Served'])
          await click(kitchen, { selector: `${ticket} button.storefront-cta`, text })
      }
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
