import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

export async function verifyGroupPickup(origin: string) {
  assert.equal(new URL(origin).hostname, '127.0.0.1', 'Group orders require a disposable local demo')
  const options = { shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } }
  const browser = await launch(options)
  let guest: typeof browser | undefined
  const { cdp } = browser

  try {
    await cdp.send('Page.navigate', { url: origin + '/places/nonna-pia' })
    await click(cdp, 'button[aria-label="Add Bread and Oil"]', { timeoutMs: 25_000 })
    // Let the real server save the host's basket but delay the confirmation.
    await cdp.evaluate(`(() => {
      const fetch = window.fetch.bind(window)
      window.fetch = async (resource, options) => {
        const response = await fetch(resource, options)
        const path = new URL(response.url).pathname
        if (path.startsWith('/api/groups/') && path.endsWith('/lines') && response.ok)
          await new Promise(resolve => { window.confirmDishes = resolve })
        if (path.startsWith('/api/groups/') && path.endsWith('/status') && response.ok) {
          window.lockRequests = (window.lockRequests || 0) + 1
          window.offline = true
          throw new TypeError('Disconnected after the host locked additions')
        }
        if (window.offline && path.startsWith('/api/groups/'))
          throw new TypeError('Group unavailable')
        return response
      }
    })()`)
    await click(cdp, '.group-order-callout button')
    await click(cdp, '#group-host-name')
    await cdp.send('Input.insertText', { text: 'Alex' })
    await click(cdp, '[data-group-sheet] form button[type=submit]')
    await waitFor(() => cdp.evaluate("Boolean(document.querySelector('#group-link')?.value)"), 10_000)
    const invitation = await cdp.evaluate<string>("document.querySelector('#group-link').value")
    assert.equal(new URL(invitation).origin, origin)
    await click(cdp, { selector: '[data-group-sheet] button', text: 'Done' })
    await click(cdp, '[data-testid="place-floating-view-cart"]')
    const checkout = '[data-checkout-step=cart] .checkout-foot button.storefront-cta'
    await waitFor(() => cdp.evaluate(`typeof window.confirmDishes === 'function'
      && document.querySelector('[data-group-lines] [role=status]')?.innerText.includes('Saving your group order')`),
      15_000, { label: 'The basket announces the pending group save' })
    assert.equal(await cdp.evaluate(`document.querySelector('${checkout}')?.disabled`), true)
    await cdp.evaluate('window.confirmDishes()')
    await waitFor(() => cdp.evaluate(`document.querySelector('${checkout}')?.disabled === false`), 10_000)
    guest = await launch(options)
    const visitor = guest.cdp
    await visitor.send('Page.navigate', { url: invitation })
    await click(visitor, '#group-member-name')
    await visitor.send('Input.insertText', { text: 'Sam' })
    await click(visitor, '[data-group-sheet] form button[type=submit]')
    await click(visitor, 'button[aria-label="Add Bread and Oil"]')
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-group-lines]')?.innerText.includes('Sam')`),
      15_000, { label: 'The host receives the guest’s dish' })

    await click(cdp, { selector: '[data-group-lines] button', text: 'Stop taking additions' })
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-group-lines] [role=alert]')?.innerText.includes('Check the basket')`), 10_000)
    assert.equal(await cdp.evaluate(`document.querySelector('${checkout}')?.disabled`), true)
    // Keep background polls offline until the host retries.
    await cdp.evaluate(`document.querySelector('[data-group-lines]').addEventListener('click', () => {
      window.offline = false
    }, { capture: true, once: true })`)
    await click(cdp, { selector: '[data-group-lines] button', text: 'Try again' })
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-group-lines] button[aria-pressed=true]')?.innerText.includes('Take additions again')`), 10_000)
    assert.equal(await cdp.evaluate('window.lockRequests'), 1)
    await click(cdp, checkout)
    await click(cdp, { selector: '[data-checkout-step=addons] .checkout-foot button', text: 'No thanks' })
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-checkout-step=checkout]')?.offsetWidth)`), 10_000)
    await click(cdp, { selector: '[data-checkout-step=checkout] .segmented button > span', text: 'Pickup' })
    await click(cdp, '[data-checkout-step=checkout] .checkout-foot button')
    await waitFor(() => cdp.evaluate(`['Alex', 'Sam'].every(name => document.querySelector('[data-checkout-step=review]')?.innerText.includes(name))`),
      15_000, { label: 'Both diners are on the final review' })
    await click(cdp, { selector: '[data-checkout-step=review] .checkout-foot button', text: 'Confirm order' })
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-order-receipt] a[href^="/track?"]'))`),
      20_000, { label: 'The host receives a tracking link' })
    await waitFor(() => visitor.evaluate(`document.querySelector('[data-group-banner]')?.innerText.includes('This group order was placed.')`),
      15_000, { label: 'The guest sees that the shared order was placed' })
    console.log('Two diners shared one basket at 320px. The host recovered a lost lock response, reviewed both dishes and received tracking.')
  }
  finally {
    await guest?.close()
    await browser.close()
  }
}
