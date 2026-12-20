import { isOfferDeviceId, revokeOfferDeviceForUser } from '../Courier/offer-notifications'

interface SignOutRequest {
  get: (key: string) => unknown
}

/**
 * What a signing-out device asks the server to forget for the person signing
 * out: the courier offer alerts registered under its device ID
 * (`offer_device`). Anything malformed is ignored; sign-out itself never
 * depends on it.
 */
export async function forgetSignedOutDevice(userId: number, request: SignOutRequest): Promise<void> {
  const offerDevice = request.get('offer_device')
  if (isOfferDeviceId(offerDevice))
    await revokeOfferDeviceForUser(userId, offerDevice.toLowerCase())
}
