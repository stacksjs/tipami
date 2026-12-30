import { revokeActiveDevices } from '../../Queries/Notify/devices'

/**
 * Stop every push to the phones an account is signed in on. A password is
 * often reset because a phone is gone, and its alerts carry the links to the
 * person's orders. A phone they still have signs up again once they sign in.
 */
export async function revokeDevicesOf(userId: number): Promise<void> {
  await revokeActiveDevices(new Date().toISOString(), userId)
}
