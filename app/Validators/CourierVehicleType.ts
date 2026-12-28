import { defineValidator } from '@stacksjs/validation'
import { isCourierVehicleType } from '../Actions/Courier/vehicle-type'
import { t } from '../Actions/Locale/translate'

/**
 * Courier vehicle type validator (`'CourierVehicleType'` or
 * `'courier-vehicle-type'`).
 */
export default defineValidator({
  name: 'CourierVehicleType',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!isCourierVehicleType(value))
      return t('courier.vehicle_required')

    return true
  },
})
