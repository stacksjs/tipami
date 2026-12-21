import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { signInOnWeb } from './support/sign-in'

const origin = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247').origin
assert.equal(new URL(origin).hostname, '127.0.0.1', 'Only edit the menu in a disposable local demo')
const slug = 'nonna-pia'
const dish = 'Bread and Oil'
const menu = async () => {
  const result = await fetch(`${origin}/api/businesses/${slug}/menu`)
  assert.equal(result.status, 200)
  const { data } = await result.json() as { data: { sections: { items: {
    id: number, name: string, priceCents: number,
    groups: { allowsQuantity: boolean, options: { id: number }[] }[]
  }[] }[] } }
  const item = data.sections.flatMap(section => section.items).find(item => item.name === dish)
  assert(item)
  return item
}
const item = await menu()
assert.equal(item.groups.length, 0)
const browser = { shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 }
const merchant = await launch(browser)
try {
  const { cdp } = merchant
  await signInOnWeb(cdp, 'nonna@tipami.test', { origin })
  await cdp.send('Page.navigate', { url: `${origin}/menu-options?business=${slug}&item=${item.id}` })
  await click(cdp, { selector: 'main form button', text: 'Add group' })
  const fill = async (selector: string, text: string) => {
    await click(cdp, selector)
    await cdp.evaluate(`document.querySelector('${selector}').select()`)
    await cdp.send('Input.insertText', { text })
  }
  await fill('article > div > label > input[maxlength="120"]', 'Extras')
  await fill('article input[max="50"][min="1"]', '2')
  await click(cdp, 'article > label input[type=checkbox]')
  await fill('fieldset input[type=text]', 'Olives')
  await fill('fieldset input[type=number]', '1.50')
  await click(cdp, 'main form button[type=submit]')
  await waitFor(() => cdp.evaluate('document.querySelector("main").innerText.includes("Menu options saved.")'), 15_000, { label: 'merchant saves repeatable extras' })
  assert(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth'))
}
finally {
  await merchant.close()
}

const [group] = (await menu()).groups
assert(group?.allowsQuantity)
const option = group.options[0]!
const buyer = await launch(browser)
try {
  const { cdp } = buyer
  await cdp.send('Page.navigate', { url: `${origin}/places/${slug}` })
  await click(cdp, `button[aria-label="Add ${dish}"]`, { timeoutMs: 25_000 })
  const more = 'button[aria-label="One more Olives"]'
  const less = 'button[aria-label="One fewer Olives"]'
  const add = '[data-testid="dish-add-to-cart-cta"]'
  for (const [button, count] of [[more, 1], [more, 2], [less, 1], [more, 2]] as const) {
    await click(cdp, button)
    const total = ((item.priceCents + 150 * count) / 100).toFixed(2)
    await waitFor(() => cdp.evaluate(`document.querySelector('${add}')?.innerText.includes('${total}')`), 5000, { label: 'configured price includes each extra' })
    assert.equal(await cdp.evaluate(`document.querySelector('${more}').disabled`), count === 2)
  }
  assert(await cdp.evaluate(`['${less}', '${more}'].every(selector => {
    const rect = document.querySelector(selector).getBoundingClientRect()
    return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth
  })`))
  await click(cdp, add)
  const ids = await waitFor(() => cdp.evaluate<number[] | null>(`JSON.parse(localStorage.getItem('tipami.cart.${slug}'))?.lines[0]?.modifierIds`))
  assert.deepEqual(ids, [option.id, option.id])
  await click(cdp, `button[aria-labelledby="dish-name-${item.id}"]`)
  await click(cdp, more)
  await click(cdp, add)
  const stored = `JSON.parse(localStorage.getItem('tipami.cart.${slug}')).lines`
  await waitFor(() => cdp.evaluate(`${stored}.length === 2`), 5000, { label: 'save both configurations of the same dish' })
  const menuMore = `#menu button[aria-label="One more ${dish} · Olives"]`
  const menuLess = `#menu button[aria-label="One fewer ${dish} · Olives"]`
  await click(cdp, menuMore)
  await waitFor(() => cdp.evaluate(`JSON.stringify(${stored}.map(line => line.quantity)) === '[1,2]'`), 5000, { label: 'Menu plus repeats the named variant' })
  await click(cdp, menuLess)
  await waitFor(() => cdp.evaluate(`JSON.stringify(${stored}.map(line => line.quantity)) === '[1,1]'`), 5000, { label: 'Menu minus removes the named portion' })
  await click(cdp, '[data-testid="place-floating-view-cart"]')
  await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('.checkout-lines')).some(list =>
    list.getClientRects().length && list.innerText.includes('2× Olives'))`), 5000, { label: 'the basket shows the purchased quantity' })
  const actions = '.basket-items .qty-pill button'
  const names = await cdp.evaluate<string[]>(`Array.from(document.querySelectorAll('${actions}'), button => button.getAttribute('aria-label'))`)
  assert.deepEqual(names, [
    `Remove ${dish} · 2× Olives`, `One more ${dish} · 2× Olives`,
    `Remove ${dish} · Olives`, `One more ${dish} · Olives`,
  ], 'Each quantity control names its exact configuration')
  const change = async (label: string, quantities: number[]) => {
    await click(cdp, `${actions}[aria-label="${label}"]`)
    await waitFor(() => cdp.evaluate(`JSON.stringify(${stored}.map(line => line.quantity)) === '${JSON.stringify(quantities)}'`), 5000, { label })
  }
  await change(`One more ${dish} · 2× Olives`, [2, 1])
  await change(`One fewer ${dish} · 2× Olives`, [1, 1])
  await change(`Remove ${dish} · Olives`, [1])
  assert.deepEqual(await cdp.evaluate(`${stored}[0].modifierIds`), [option.id, option.id])
  await click(cdp, '[data-checkout-step=cart] button[aria-label="Group order"]')
  await click(cdp, '#group-host-name')
  await cdp.send('Input.insertText', { text: 'Alex' })
  await click(cdp, '[data-group-sheet] form button[type=submit]')
  const invitation = await waitFor(() => cdp.evaluate<string>("document.querySelector('#group-link')?.value"), 10_000)
  assert.equal(new URL(invitation).origin, origin)
  await click(cdp, { selector: '[data-group-sheet] button', text: 'Done' })
  const guest = await launch(browser)
  const remove = '[data-group-lines] .group-line-remove'
  const configure = async (visitor: typeof cdp, double: boolean) => {
    await click(visitor, `button[aria-label="Add ${dish}"]`)
    await click(visitor, more)
    if (double) {
      await click(visitor, more)
      await click(visitor, { selector: 'button', text: 'Anything the kitchen should know?' })
      await click(visitor, '#item-note')
      await visitor.send('Input.insertText', { text: 'On the side' })
    }
    await click(visitor, add)
  }
  const joinAsSam = async (visitor: typeof cdp, double: boolean) => {
    await visitor.send('Page.navigate', { url: invitation })
    await click(visitor, '#group-member-name')
    await visitor.send('Input.insertText', { text: 'Sam' })
    await click(visitor, '[data-group-sheet] form button[type=submit]')
    await configure(visitor, double)
  }
  try {
    await joinAsSam(guest.cdp, true)
    await waitFor(() => cdp.evaluate(`document.querySelector('${remove}')?.disabled === false`), 15_000, { label: 'Host receives the guest dish' })
    assert.deepEqual(await cdp.evaluate(`(() => {
      const button = document.querySelector('${remove}')
      const rect = button.getBoundingClientRect()
      return [button.getAttribute('aria-label'), button.closest('li').innerText.includes('2× Olives'), rect.width >= 44 && rect.height >= 44]
    })()`), [`Remove from the group order: Sam · ${dish} · 2× Olives · On the side`, true, true])
    const secondGuest = await launch(browser)
    try {
      await joinAsSam(secondGuest.cdp, false)
      const single = `${remove}[aria-label="Remove from the group order: Sam · ${dish} · Olives"]`
      await waitFor(() => cdp.evaluate(`document.querySelector('${single}')?.disabled === false`), 15_000, { label: 'Host sees the second Sam' })
      await cdp.evaluate(`document.querySelector('${single}').focus()`)
      const stillFocused = () => cdp.evaluate(`document.activeElement === document.querySelector('${single}')`)
      const guestDish = `${dish} · 2× Olives · On the side`
      await click(guest.cdp, `#menu button[aria-label="One more ${guestDish}"]`)
      await waitFor(() => cdp.evaluate(`document.querySelector('${remove}')?.closest('li').innerText.includes('2 × ${dish}')`),
        15_000, { label: 'A quantity change keeps the original join order' })
      assert.ok(await stillFocused(), 'Refreshing the other guest preserves focus')
      // A diner gets a new join time only after their last line disappears.
      for (let remaining = 1; remaining >= 0; remaining--) {
        await click(guest.cdp, `#menu button[aria-label="One fewer ${guestDish}"]`)
        await waitFor(() => cdp.evaluate(`document.querySelectorAll('${remove}').length === ${remaining + 1} &&
          document.querySelector('${remove}').closest('li').innerText.includes('1 × ${dish}')`),
          15_000, { label: 'Guest portions left in the host basket: ' + remaining })
      }
      assert.ok(await stillFocused(), 'Removing the first guest preserves focus')
      await configure(guest.cdp, true)
      await waitFor(() => cdp.evaluate(`document.querySelectorAll('${remove}').length === 2 && document.querySelector('${remove}').matches('${single}')`),
        15_000, { label: 'A returning guest follows the remaining guest' })
      assert.ok(await stillFocused(), 'Focus follows the second Sam')
      await click(cdp, single)
      await waitFor(() => cdp.evaluate(`document.querySelectorAll('${remove}').length === 1 && document.querySelector('${remove}').ariaLabel.includes('On the side')`),
        10_000, { label: 'Removing the single portion keeps the other Sam’s dish' })
      await click(cdp, remove)
      await waitFor(() => cdp.evaluate(`!document.querySelector('${remove}')`), 10_000, { label: 'Remove the remaining guest dish' })
    }
    finally {
      await secondGuest.close()
    }
    assert.equal(await cdp.evaluate(`document.querySelectorAll('${actions}').length`), 2)
  }
  finally {
    await guest.close()
  }
  console.log('At 320px the basket kept both configurations distinct and focus stayed with the right diner across group changes.')
}
finally {
  await buyer.close()
}
