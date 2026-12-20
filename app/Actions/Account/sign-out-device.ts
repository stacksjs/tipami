import { isOfferDeviceId, revokeOfferDeviceForUser } from '../Courier/offer-notifications'
import { forgetActivityTokensByValue } from '../Order/activity-push'

interface SignOutRequest {
  get: (key: string) => unknown
}

/**
 * What a signing-out device asks the server to forget for the person signing
 * out: the courier offer alerts registered under its device ID
 * (`offer_device`), and the push tokens of the order Live Activities it
 * showed (`activity_tokens`), so the next person's lock screen never hears
 * about the previous person's orders. Anything malformed is ignored; sign-out
 * itself never depends on it.
 */
export async function forgetSignedOutDevice(userId: number, request: SignOutRequest): Promise<void> {
  const offerDevice = request.get('offer_device')
  if (isOfferDeviceId(offerDevice))
    await revokeOfferDeviceForUser(userId, offerDevice.toLowerCase())
  await forgetActivityTokensByValue(request.get('activity_tokens'))
}
