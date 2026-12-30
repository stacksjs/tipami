import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { syncSearchHqIndexes } from '../Actions/Search/searchhq'

export default new Job({
  name: 'SyncSearchHqIndex',
  description: 'Keep SearchHQ place and dish collections synced with the live Tipami catalog',
  tries: 2,
  backoff: 60,
  timeout: 120,

  async handle() {
    const summary = await syncSearchHqIndexes()
    if (!summary.skipped)
      log.info('[job] SyncSearchHqIndex completed', summary)
  },
})
