import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { clearOldPersonalData } from '../Actions/Account/retention'

export default new Job({
  name: 'ClearOldPersonalData',
  description: 'Clears contact details of finished bookings, claims, inquiries and orders after TIPAMI_PERSONAL_DATA_RETENTION_DAYS. Does nothing while that is unset.',
  queue: 'default',
  tries: 2,
  backoff: 300,
  handle: async () => {
    const cleared = await clearOldPersonalData()
    if (Object.keys(cleared).length > 0)
      log.info('[job] ClearOldPersonalData', cleared)
  },
})
