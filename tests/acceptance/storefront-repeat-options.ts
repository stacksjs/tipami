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
  await click(cdp, '[data-testid="place-floating-view-cart"]')
  await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('.checkout-lines')).some(list =>
    list.getClientRects().length && list.innerText.includes('2× Olives'))`), 5000, { label: 'the basket shows the purchased quantity' })
  console.log('A merchant enabled repeatable extras and a buyer priced and saved two portions at 320px.')
}
finally {
  await buyer.close()
}
