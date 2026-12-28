import { defineValidator } from '@stacksjs/validation'
import { isStopAction } from '../Actions/Delivery/advance-stop'
import { t } from '../Actions/Locale/translate'

/**
 * Courier delivery stop transition action validator (`'StopAction'` or
 * `'stop-action'`). Accepts `'start'`, `'complete'`, or `'fail'`.
 */
export default defineValidator({
  name: 'StopAction',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!isStopAction(value))
      return t('replies.stop_action_invalid')

    return true
  },
})
