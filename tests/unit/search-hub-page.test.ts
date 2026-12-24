import { expect, test } from 'bun:test'
import { BROWSER_RECENT_SEARCHES } from '../../resources/lib/buyer-storage'
import { mountedPages, reachable } from '../support/mounted-page'

/** The search page before anything is typed. */

const { answers, buttons, page, until, words } = await mountedPages('https://tipami.test/search')

test('a recent search can be hit, opened and removed', async () => {
  localStorage.setItem(BROWSER_RECENT_SEARCHES, JSON.stringify(['ramen']))
  answers(() => undefined)
  await page('search.stx')
  await until(() => buttons(/ramen/).length > 0, 'the recent search')
  const remove = buttons(/ramen/)[0]!
  expect(reachable(remove)).toBe(true)
  expect(reachable(document.querySelector('.search-recent-rows a')!)).toBe(true)
  remove.click()
  await until(() => !words().includes('ramen'), 'the search to go')
})
