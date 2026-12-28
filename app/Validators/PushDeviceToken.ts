import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

const PUSH_TOKEN_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_:-]{15,511}$/

/**
 * Native push registration token validator (`'PushDeviceToken'` or
 * `'push-device-token'`). Validates FCM/APNs token shape (16-512 chars).
 */
export default defineValidator({
  name: 'PushDeviceToken',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!PUSH_TOKEN_PATTERN.test(value))
      return t('replies.device_invalid')

    return true
  },
})
