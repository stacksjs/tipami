import { expect, test } from 'bun:test'
import { mountedPages } from '../support/mounted-page'

const { answers, page, until, visible } = await mountedPages('https://tipami.test/carts')

test('each cart owns its options panel and Escape returns focus to the opener', async () => {
  answers(() => Response.json({ data: {} }))
  for (const slug of ['cafe', 'bistro']) {
    localStorage.setItem('tipami.cart.' + slug, JSON.stringify({
      savedAt: Date.now(), businessName: slug, lines: [{ productId: 1, name: 'Bread', quantity: 1, unitCents: 500 }],
    }))
  }
  await page('carts.stx')
  const triggers = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-cart-menu] button[aria-controls]')).filter(visible)
  await until(() => triggers().length === 2, 'two options buttons')
  const [first, second] = triggers()
  const id = first!.getAttribute('aria-controls')!
  expect(id).not.toBe(second!.getAttribute('aria-controls'))
  expect(first!.getAttribute('aria-expanded')).toBe('false')
  first!.click()
  await until(() => first!.getAttribute('aria-expanded') === 'true', 'options to open')
  const remove = document.getElementById(id)!.querySelector('button')!
  remove.focus()
  remove.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await until(() => first!.getAttribute('aria-expanded') === 'false', 'options to close')
  expect(document.activeElement === first).toBe(true)
})
