import { defineCommand } from '@stacksjs/cli'
import { log } from '@stacksjs/logging'
import { isSearchHqWritable, syncSearchHqIndexes } from '../Actions/Search/searchhq'

/**
 * Sync Tipami's businesses and menu dishes into SearchHQ (`https://pool.searchhq.org`).
 * Connect first with `./buddy hq:connect searchhq --env production`.
 */
export default defineCommand((cli) => {
  cli
    .command('search:sync', 'Index live businesses and menu dishes into SearchHQ')
    .action(async () => {
      if (!isSearchHqWritable()) {
        log.warn('SearchHQ is not connected yet. Run `./buddy hq:connect searchhq` first.')
        return
      }
      const summary = await syncSearchHqIndexes()
      log.success(`Synced ${summary.places} places, ${summary.dishes} dishes, and ${summary.synonyms} synonym groups to SearchHQ.`)
    })
})
