import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { pruneOldRecords } from '../Actions/Maintenance/prune-records'

export default new Job({
  name: 'PruneOldRecords',
  description: 'Deletes logged errors, checkout attempts and placement keys older than 90 days.',
  queue: 'default',
  tries: 2,
  backoff: 300,
  handle: async () => {
    const pruned = await pruneOldRecords()
    if (Object.keys(pruned).length > 0)
      log.info('[job] PruneOldRecords', pruned)
  },
})
