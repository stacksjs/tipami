import { join } from 'node:path'
import process from 'node:process'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'

/**
 * /robots.txt - keep this site out of search results entirely.
 *
 * Overrides the framework default, which allows crawling in production. That
 * default is right for a real product and wrong for this one: Tipami lists
 * real Los Angeles businesses alongside invented reviews, menus and prices, and
 * a search engine that indexes those pages would put fiction about a real
 * restaurant in front of people looking for the real thing.
 *
 * The rules, and why search engines may fetch pages they must not index, are
 * in `public/robots.txt`: one file, whichever process answers.
 *
 * Deliberately not conditional on APP_ENV. This site is a demonstration in
 * every environment it will ever run in, so there is no environment where
 * being indexed becomes correct.
 */
export default new Action({
  name: 'RobotsAction',
  description: 'Serve the robots.txt that keeps the demo out of search results',
  method: 'GET',

  async handle() {
    const rules = await Bun.file(join(process.cwd(), 'public', 'robots.txt')).text().catch(() => 'User-agent: *\nDisallow: /\n')
    return response.text(rules, 200, {
      'Cache-Control': 'public, max-age=86400',
    })
  },
})
